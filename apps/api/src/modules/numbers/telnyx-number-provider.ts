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
 * Telnyx adapter (Sprint 9; endpoint shapes checked in Sprint 12 against the Telnyx API v2 OpenAPI reference, vault 42).
 * Selected only by `NUMBER_PROVIDER=telnyx` AND a non-empty `TELNYX_API_KEY` (see `number-provider.factory.ts`). With an
 * empty key every method refuses before any network I/O. No test calls the live API: the shapes below come from the public
 * reference and stay unverified against a live account until the user supplies a key.
 *
 * Endpoints used:
 * - search: GET /v2/available_phone_numbers (filter[country_code] is required by Telnyx on every search)
 * - quote: the same endpoint, filtered by digits (`filter[phone_number][contains]`), exact match kept client side
 * - order: POST /v2/number_orders, body `{ phone_numbers: [{ phone_number }] }`, answered 200
 * - listOwned: GET /v2/phone_numbers (page[size] up to 250)
 * - release: GET /v2/phone_numbers (`filter[phone_number]`, digits only) to find the id, then DELETE /v2/phone_numbers/{id}
 *
 * The API key is sent only as the Bearer header. It is never logged, and error messages never contain it.
 */
const DEFAULT_BASE_URL = 'https://api.telnyx.com/v2';
const REQUEST_TIMEOUT_MS = 10_000;
/** The largest `page[size]` Telnyx accepts on GET /phone_numbers. The first page is enough for a shop listing. */
const PAGE_SIZE = 250;
/** Fallback ISO code when the carrier does not say the country (ISO 3166 "unknown" range). */
const UNKNOWN_COUNTRY = 'ZZ';
/** `filter[phone_number_type]` values (OpenAPI enum: local, toll_free, mobile, national, shared_cost). */
const TYPE_FILTER: Readonly<Record<InventoryNumberType, string>> = { LOCAL: 'local', TOLL_FREE: 'toll_free' };
/** NANP toll-free area codes. The search response has no type field, so a +1 number is typed from its area code. */
const NANP_TOLL_FREE_NPA = new Set(['800', '833', '844', '855', '866', '877', '888']);

export interface TelnyxNumberProviderOptions {
  apiKey: string;
  baseUrl?: string;
  /** Injection point for the (never-used-in-tests) network layer. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** The type of a number: NANP toll-free by area code, otherwise the requested type, otherwise LOCAL. */
function typeOf(numberE164: string, requested: InventoryNumberType | undefined): InventoryNumberType {
  if (numberE164.startsWith('+1') && NANP_TOLL_FREE_NPA.has(numberE164.slice(2, 5))) return 'TOLL_FREE';
  return requested ?? 'LOCAL';
}

/** The first `region_information` entry of one type (`country_code`, `state`, `rate_center` or `location`). */
function regionOf(regions: Json[], type: string): string | undefined {
  return str(regions.find((r) => r.region_type === type)?.region_name);
}

export class TelnyxNumberProvider implements NumberProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: TelnyxNumberProviderOptions) {
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  }

  async search(criteria: SearchCriteria): Promise<InventoryNumber[]> {
    const qs = new URLSearchParams({
      'filter[country_code]': criteria.countryCode,
      'filter[limit]': String(PAGE_SIZE),
      'filter[features][]': 'voice',
    });
    if (criteria.numberType !== undefined) qs.set('filter[phone_number_type]', TYPE_FILTER[criteria.numberType]);
    if (criteria.areaCode !== undefined) qs.set('filter[national_destination_code]', criteria.areaCode);
    if (criteria.region !== undefined) qs.set('filter[administrative_area]', criteria.region);
    const { status, data } = await this.request('GET', `/available_phone_numbers?${qs.toString()}`);
    if (status !== 200) throw new NumberProviderUnavailableError();
    return rowsOf(data)
      .map((row) => this.toInventory(row, criteria.countryCode, criteria.numberType))
      .filter((n): n is InventoryNumber => n !== null)
      .filter((n) => criteria.prefix === undefined || n.numberE164.slice(1).startsWith(criteria.prefix))
      .slice(0, criteria.limit);
  }

  async quote(numberE164: string): Promise<InventoryNumber | null> {
    // Telnyx requires filter[country_code] on every search. NANP numbers are tried as US, then CA (the same routing as the
    // Vonage adapter). Other calling codes have no table here yet, so they are not quoted (number_not_available).
    const countries = numberE164.startsWith('+1') ? ['US', 'CA'] : [];
    for (const countryCode of countries) {
      const qs = new URLSearchParams({
        'filter[country_code]': countryCode,
        'filter[phone_number][contains]': numberE164.slice(1),
        'filter[features][]': 'voice',
        'filter[limit]': '10',
      });
      const { status, data } = await this.request('GET', `/available_phone_numbers?${qs.toString()}`);
      if (status !== 200) throw new NumberProviderUnavailableError();
      const hit = rowsOf(data).find((row) => row.phone_number === numberE164);
      const quoted = hit ? this.toInventory(hit, countryCode) : null;
      if (quoted) return quoted;
    }
    return null;
  }

  async order(numberE164: string): Promise<OwnedNumber> {
    const { status, data } = await this.request('POST', '/number_orders', { phone_numbers: [{ phone_number: numberE164 }] });
    if (status === 422 || status === 409) throw new NumberUnavailableError(numberE164);
    if (status !== 200 && status !== 201) throw new NumberProviderUnavailableError();
    const order: Json = isRecord(data) && isRecord(data.data) ? data.data : {};
    // The order status enum is pending | success | failure. A failed order bought nothing, so it is not reported as bought.
    if (order.status === 'failure') throw new NumberUnavailableError(numberE164);
    const listed = (Array.isArray(order.phone_numbers) ? order.phone_numbers : []).filter(isRecord);
    const ordered = listed.find((row) => row.phone_number === numberE164) ?? listed[0];
    return { numberE164, countryCode: str(ordered?.country_iso_alpha2) ?? UNKNOWN_COUNTRY };
  }

  async release(numberE164: string): Promise<void> {
    const found = await this.findOwnedId(numberE164);
    if (found === null) throw new NumberNotOwnedError(numberE164);
    const { status } = await this.request('DELETE', `/phone_numbers/${encodeURIComponent(found)}`);
    if (status !== 200 && status !== 204) throw new NumberProviderUnavailableError();
  }

  async listOwned(): Promise<OwnedNumber[]> {
    const { status, data } = await this.request('GET', `/phone_numbers?page[size]=${PAGE_SIZE}`);
    if (status !== 200) throw new NumberProviderUnavailableError();
    return rowsOf(data)
      .filter((row) => row.status !== 'deleted')
      .map((row) => ({ numberE164: str(row.phone_number), countryCode: str(row.country_iso_alpha2) ?? UNKNOWN_COUNTRY }))
      .filter((o): o is OwnedNumber => o.numberE164 !== undefined && NUMBER_E164_RE.test(o.numberE164));
  }

  /** `filter[phone_number]` answers only to digits (a plus sign returns nothing), so the plus is dropped and the match is exact. */
  private async findOwnedId(numberE164: string): Promise<string | null> {
    const qs = new URLSearchParams({ 'filter[phone_number]': numberE164.slice(1), 'page[size]': String(PAGE_SIZE) });
    const { status, data } = await this.request('GET', `/phone_numbers?${qs.toString()}`);
    if (status !== 200) throw new NumberProviderUnavailableError();
    const hit = rowsOf(data).find((row) => row.phone_number === numberE164 && row.status !== 'deleted');
    return hit ? (str(hit.id) ?? null) : null;
  }

  /** Maps one `available_phone_numbers` row. A row without a monthly or set-up price is skipped, never shown as free. */
  private toInventory(row: Json, countryFallback: string, requested?: InventoryNumberType): InventoryNumber | null {
    const numberE164 = str(row.phone_number);
    if (!numberE164 || !NUMBER_E164_RE.test(numberE164)) return null;
    const cost = isRecord(row.cost_information) ? row.cost_information : {};
    const monthly = str(cost.monthly_cost);
    const upfront = str(cost.upfront_cost);
    if (monthly === undefined || upfront === undefined) return null;
    const currency = str(cost.currency) ?? 'USD';
    const regions = Array.isArray(row.region_information) ? row.region_information.filter(isRecord) : [];
    return {
      numberE164,
      countryCode: regionOf(regions, 'country_code') ?? countryFallback,
      areaCode: numberE164.startsWith('+1') ? numberE164.slice(2, 5) : null,
      locality: regionOf(regions, 'location') ?? regionOf(regions, 'rate_center') ?? null,
      numberType: typeOf(numberE164, requested),
      monthlyPrice: { amount: monthly, currency },
      setupPrice: { amount: upfront, currency },
    };
  }

  /**
   * The only place that talks to the network. Refuses first when there is no key, so a missing key sends nothing.
   * Returns the HTTP status and the parsed JSON body (or `undefined`). Network failures become
   * `NumberProviderUnavailableError`, which carries no provider detail.
   */
  private async request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    if (this.apiKey === '') throw new NumberProviderUnconfiguredError();
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new NumberProviderUnavailableError();
    }
    const text = res.status === 204 ? '' : await res.text().catch(() => '');
    let data: unknown;
    try {
      data = text ? (JSON.parse(text) as unknown) : undefined;
    } catch {
      data = undefined;
    }
    return { status: res.status, data };
  }
}

/** The records of a `{ data: [...] }` body. Anything else is an empty list. */
function rowsOf(data: unknown): Json[] {
  return isRecord(data) && Array.isArray(data.data) ? data.data.filter(isRecord) : [];
}
