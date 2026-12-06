import type { InventoryNumber, InventoryNumberType } from '@azidtalk/shared-types';
import {
  NUMBER_E164_RE,
  NumberNotOwnedError,
  NumberProviderUnavailableError,
  NumberProviderUnconfiguredError,
  NumberUnavailableError,
  type NumberProvider,
  type OwnedNumber,
  type SearchCriteria,
} from './number-provider.port.js';

/**
 * Vonage Numbers adapter (Sprint 12, vault 38). DISABLED unless `NUMBER_PROVIDER=vonage` AND both `VONAGE_API_KEY` and
 * `VONAGE_API_SECRET` are non-empty (see `number-provider.factory.ts`). With empty credentials every method refuses before
 * any network I/O. No test calls the live API; the tests stub `fetch`.
 *
 * Endpoints (Vonage Numbers API, verified against the Vonage Node SDK `packages/numbers` on 2026-12-03):
 * - GET  https://rest.nexmo.com/number/search      country, type, features, pattern, search_pattern, size, index
 * - GET  https://rest.nexmo.com/account/numbers    pattern, search_pattern, size, index (owned numbers)
 * - POST https://rest.nexmo.com/number/buy        form: country, msisdn
 * - POST https://rest.nexmo.com/number/cancel     form: country, msisdn
 * Authentication is HTTP Basic with the API key and secret (`Authorization: Basic base64(key:secret)`). The secret never
 * goes into a URL, a log line or an error message. Vonage numbers carry no `+`, so E.164 is `+` plus `msisdn`.
 *
 * Unverified in this sprint (see the vault note): the currency of `cost` (assumed EUR), that `cost` is a monthly price,
 * that the set-up price is zero, and that Basic auth is accepted on every Numbers endpoint.
 *
 * Country: buy and cancel need the ISO country of the number. The port does not carry it, so the adapter uses, in order,
 * the country it saw for that number in this process (a search or quote), then the calling-code table below. A wrong
 * country is refused by Vonage, so it can never buy a different number.
 */
const DEFAULT_BASE_URL = 'https://rest.nexmo.com';
const REQUEST_TIMEOUT_MS = 10_000;
/** Page size for listings and searches (Vonage `size`). */
const PAGE_SIZE = 50;
/** Upper bound on account listing pages (2 000 numbers). A listing still incomplete after this fails instead of truncating. */
const MAX_OWNED_PAGES = 40;
/** Vonage quotes API prices in EUR. Assumed, not confirmed in the spec. */
const PRICE_CURRENCY = 'EUR';
/** Vonage does not charge a separate set-up fee for a number (assumed, see above). */
const SETUP_PRICE = '0.00';
const PRICE_RE = /^[0-9]{1,6}(\.[0-9]{1,4})?$/;
/** Vonage `search_pattern`: 0 starts with, 1 contains, 2 ends with (SDK `SearchPattern`). */
const SEARCH_START_WITH = '0';
const UNKNOWN_COUNTRY = 'ZZ';
/** Bound on the in-process country hints (about 100 bytes each). */
const MAX_REMEMBERED_COUNTRIES = 10_000;

/**
 * Calling code -> ISO country for numbers the adapter must route without a memory of them. Only the codes listed are
 * routed. The first entry for a code wins, so `1` resolves to US (NANP default); Canada is tried second in `quote`.
 */
const CALLING_CODES: ReadonlyArray<readonly [iso: string, code: string]> = [
  ['US', '1'],
  ['CA', '1'],
  ['GB', '44'],
  ['DE', '49'],
  ['FR', '33'],
  ['NL', '31'],
  ['ES', '34'],
  ['IT', '39'],
  ['IE', '353'],
  ['SE', '46'],
  ['NO', '47'],
  ['DK', '45'],
  ['FI', '358'],
  ['CH', '41'],
  ['AT', '43'],
  ['BE', '32'],
  ['PT', '351'],
  ['PL', '48'],
  ['AU', '61'],
  ['NZ', '64'],
  ['JP', '81'],
  ['SG', '65'],
  ['IN', '91'],
  ['ZA', '27'],
  ['BR', '55'],
  ['MX', '52'],
  ['AE', '971'],
  ['IL', '972'],
];

const ISO_TO_CODE = new Map<string, string>();
const CODE_TO_ISO = new Map<string, string>();
for (const [iso, code] of CALLING_CODES) {
  if (!ISO_TO_CODE.has(iso)) ISO_TO_CODE.set(iso, code);
  if (!CODE_TO_ISO.has(code)) CODE_TO_ISO.set(code, iso);
}

/** The ISO country of an E.164 number by its longest calling-code prefix in the table, or `undefined`. */
export function countryFromE164(numberE164: string): string | undefined {
  const digits = numberE164.startsWith('+') ? numberE164.slice(1) : numberE164;
  for (let len = 3; len >= 1; len--) {
    const iso = CODE_TO_ISO.get(digits.slice(0, len));
    if (iso !== undefined && digits.startsWith(ISO_TO_CODE.get(iso)!)) return iso;
  }
  return undefined;
}

export interface VonageNumberProviderOptions {
  apiKey: string;
  apiSecret: string;
  baseUrl?: string;
  /** Injection point for the network layer. Defaults to the global `fetch`. Tests pass a stub. */
  fetchImpl?: typeof fetch;
}

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/** Maps the platform's line type to Vonage's `type` filter. `undefined` means no filter. */
function lineTypeFor(numberType: InventoryNumberType | undefined): string | undefined {
  if (numberType === 'TOLL_FREE') return 'landline-toll-free';
  if (numberType === 'LOCAL') return 'landline';
  return undefined;
}

/** Vonage returns `error-code` as a string or a number. `undefined` when the body carries none. */
function errorCodeOf(data: Json): string | undefined {
  const raw = data['error-code'];
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  if (typeof raw === 'number') return String(raw);
  return undefined;
}

export class VonageNumberProvider implements NumberProvider {
  private readonly authHeader: string;
  private readonly configured: boolean;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  /** Country of each number this process has seen. A hint only: buy and cancel fall back to the calling-code table. */
  private readonly countryByNumber = new Map<string, string>();

  constructor(options: VonageNumberProviderOptions) {
    const apiKey = options.apiKey.trim();
    const apiSecret = options.apiSecret.trim();
    this.configured = apiKey !== '' && apiSecret !== '';
    this.authHeader = this.configured ? `Basic ${Buffer.from(`${apiKey}:${apiSecret}`, 'utf8').toString('base64')}` : '';
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  }

  async search(criteria: SearchCriteria): Promise<InventoryNumber[]> {
    let pattern: string | undefined = criteria.prefix;
    if (pattern === undefined && criteria.areaCode !== undefined) {
      const code = ISO_TO_CODE.get(criteria.countryCode);
      if (code === undefined) return [];
      pattern = `${code}${criteria.areaCode}`;
    }
    const query = new URLSearchParams({
      country: criteria.countryCode,
      features: 'VOICE',
      size: String(Math.min(PAGE_SIZE, Math.max(1, criteria.limit))),
      index: '1',
    });
    const type = lineTypeFor(criteria.numberType);
    if (type !== undefined) query.set('type', type);
    if (pattern !== undefined) {
      query.set('pattern', pattern);
      query.set('search_pattern', SEARCH_START_WITH);
    }
    const { status, data } = await this.request('GET', '/number/search', { query });
    if (status !== 200) throw new NumberProviderUnavailableError();
    return this.rows(data, 'numbers')
      .map((row) => this.toInventory(row, criteria.countryCode))
      .filter((n): n is InventoryNumber => n !== null)
      .filter((n) => n.countryCode === criteria.countryCode)
      .filter((n) => criteria.prefix === undefined || n.numberE164.slice(1).startsWith(criteria.prefix))
      .slice(0, criteria.limit);
  }

  async quote(numberE164: string): Promise<InventoryNumber | null> {
    if (!NUMBER_E164_RE.test(numberE164)) return null;
    const digits = numberE164.slice(1);
    for (const country of this.quoteCountries(numberE164)) {
      const query = new URLSearchParams({
        country,
        features: 'VOICE',
        pattern: digits,
        search_pattern: SEARCH_START_WITH,
        size: '10',
        index: '1',
      });
      const { status, data } = await this.request('GET', '/number/search', { query });
      if (status !== 200) throw new NumberProviderUnavailableError();
      const hit = this.rows(data, 'numbers').find((row) => str(row.msisdn) === digits);
      if (hit) return this.toInventory(hit, country);
    }
    return null;
  }

  async order(numberE164: string): Promise<OwnedNumber> {
    const country = this.countryByNumber.get(numberE164) ?? countryFromE164(numberE164);
    if (country === undefined || !NUMBER_E164_RE.test(numberE164)) throw new NumberUnavailableError(numberE164);
    const { status, data } = await this.request('POST', '/number/buy', {
      form: { country, msisdn: numberE164.slice(1) },
    });
    // Auth and server failures leave the outcome unknown: they are not a refusal of the number.
    if (status === 401 || status === 403 || status >= 500) throw new NumberProviderUnavailableError();
    const code = errorCodeOf(data);
    if (code === '200') {
      this.remember(numberE164, country);
      return { numberE164, countryCode: country };
    }
    if (code === undefined || code === '401' || code === '403') throw new NumberProviderUnavailableError();
    throw new NumberUnavailableError(numberE164);
  }

  async release(numberE164: string): Promise<void> {
    const owned = await this.findOwned(numberE164);
    if (owned === null) throw new NumberNotOwnedError(numberE164);
    const { status, data } = await this.request('POST', '/number/cancel', {
      form: { country: owned.countryCode, msisdn: numberE164.slice(1) },
    });
    if (status !== 200 || errorCodeOf(data) !== '200') throw new NumberProviderUnavailableError();
    this.countryByNumber.delete(numberE164);
  }

  async listOwned(): Promise<OwnedNumber[]> {
    const out: OwnedNumber[] = [];
    let seen = 0;
    for (let index = 1; ; index++) {
      if (index > MAX_OWNED_PAGES) throw new NumberProviderUnavailableError();
      const query = new URLSearchParams({ size: String(PAGE_SIZE), index: String(index) });
      const { status, data } = await this.request('GET', '/account/numbers', { query });
      if (status !== 200) throw new NumberProviderUnavailableError();
      const rows = this.rows(data, 'numbers');
      for (const row of rows) {
        const owned = this.toOwned(row);
        if (owned !== null) out.push(owned);
      }
      seen += rows.length;
      const total = typeof data.count === 'number' ? data.count : undefined;
      if (rows.length < PAGE_SIZE || (total !== undefined && seen >= total)) return out;
    }
  }

  /** The owned record for one number, found by a start-with search on the account, or `null` when the account lacks it. */
  private async findOwned(numberE164: string): Promise<{ countryCode: string } | null> {
    if (!NUMBER_E164_RE.test(numberE164)) return null;
    const digits = numberE164.slice(1);
    const query = new URLSearchParams({
      pattern: digits,
      search_pattern: SEARCH_START_WITH,
      size: '10',
      index: '1',
    });
    const { status, data } = await this.request('GET', '/account/numbers', { query });
    if (status !== 200) throw new NumberProviderUnavailableError();
    const hit = this.rows(data, 'numbers').find((row) => str(row.msisdn) === digits);
    if (!hit) return null;
    const country = str(hit.country) ?? this.countryByNumber.get(numberE164) ?? countryFromE164(numberE164);
    if (country === undefined) throw new NumberProviderUnavailableError();
    return { countryCode: country };
  }

  private quoteCountries(numberE164: string): string[] {
    const known = this.countryByNumber.get(numberE164);
    if (known !== undefined) return [known];
    const iso = countryFromE164(numberE164);
    if (iso === undefined) return [];
    // NANP: a Canadian number is not found under US, so the second try is CA.
    return iso === 'US' ? ['US', 'CA'] : [iso];
  }

  private rows(data: Json, key: 'numbers'): Json[] {
    const list = data[key];
    return Array.isArray(list) ? list.filter(isRecord) : [];
  }

  private toInventory(row: Json, fallbackCountry: string): InventoryNumber | null {
    const numberE164 = this.msisdnToE164(row);
    if (numberE164 === null) return null;
    const cost = str(row.cost);
    // A number without a readable price is not offered: the Admin would confirm a price the platform cannot show.
    if (cost === undefined || !PRICE_RE.test(cost)) return null;
    const countryCode = (str(row.country) ?? fallbackCountry).toUpperCase();
    this.remember(numberE164, countryCode);
    const nanp = /^\+1([0-9]{3})[0-9]{7}$/.exec(numberE164);
    return {
      numberE164,
      countryCode,
      areaCode: nanp ? nanp[1]! : null,
      locality: null,
      numberType: row.type === 'landline-toll-free' ? 'TOLL_FREE' : 'LOCAL',
      monthlyPrice: { amount: cost, currency: PRICE_CURRENCY },
      setupPrice: { amount: SETUP_PRICE, currency: PRICE_CURRENCY },
    };
  }

  private toOwned(row: Json): OwnedNumber | null {
    const numberE164 = this.msisdnToE164(row);
    if (numberE164 === null) return null;
    const known = str(row.country)?.toUpperCase() ?? countryFromE164(numberE164);
    if (known !== undefined) this.remember(numberE164, known);
    return { numberE164, countryCode: known ?? UNKNOWN_COUNTRY };
  }

  /** Keeps the country hint for one number. The map is bounded: when it is full it is emptied, and the table takes over. */
  private remember(numberE164: string, countryCode: string): void {
    if (this.countryByNumber.size >= MAX_REMEMBERED_COUNTRIES) this.countryByNumber.clear();
    this.countryByNumber.set(numberE164, countryCode);
  }

  private msisdnToE164(row: Json): string | null {
    const msisdn = str(row.msisdn);
    if (msisdn === undefined) return null;
    const numberE164 = `+${msisdn}`;
    return NUMBER_E164_RE.test(numberE164) ? numberE164 : null;
  }

  /**
   * The only place that talks to the network. Refuses first without credentials, so a missing secret sends nothing.
   * Returns the HTTP status and the parsed JSON object (empty when the body is not an object). Network failures become
   * `NumberProviderUnavailableError`, which carries no provider detail.
   */
  private async request(
    method: 'GET' | 'POST',
    path: string,
    options: { query?: URLSearchParams; form?: Record<string, string> } = {},
  ): Promise<{ status: number; data: Json }> {
    if (!this.configured) throw new NumberProviderUnconfiguredError();
    const qs = options.query?.toString();
    const url = qs ? `${this.baseUrl}${path}?${qs}` : `${this.baseUrl}${path}`;
    const body = options.form ? new URLSearchParams(options.form).toString() : undefined;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: this.authHeader,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        },
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new NumberProviderUnavailableError();
    }
    const text = await res.text().catch(() => '');
    let parsed: unknown;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : undefined;
    } catch {
      parsed = undefined;
    }
    return { status: res.status, data: isRecord(parsed) ? parsed : {} };
  }
}
