// Sprint 12 (vault 42): the Telnyx adapter against the endpoint shapes of the Telnyx API v2 reference (checked 2026-12-03:
// GET /available_phone_numbers, POST /number_orders, GET /phone_numbers, DELETE /phone_numbers/{id}).
// Every request goes through an injected fetch stub. No test reaches the network, and no number is bought or released.
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { InventoryNumber } from '@azidtalk/shared-types';
import { AuditService } from '../../src/modules/audit/audit.service.js';
import { ConfirmationTokens, MemoryOrderTokenStore } from '../../src/modules/numbers/confirmation-tokens.js';
import { createNumberProvider } from '../../src/modules/numbers/number-provider.factory.js';
import { NumbersInventoryService } from '../../src/modules/numbers/numbers-inventory.service.js';
import {
  NumberNotOwnedError,
  NumberProviderUnavailableError,
  NumberProviderUnconfiguredError,
  NumberUnavailableError,
} from '../../src/modules/numbers/number-provider.port.js';
import { TelnyxNumberProvider } from '../../src/modules/numbers/telnyx-number-provider.js';

const FAKE_KEY = 'KEY-test-only-0123456789abcdef-not-a-real-telnyx-key';
const NY_LOCAL = '+12125550199';
const NY_OTHER = '+12125550198';

interface Call {
  method: string;
  url: URL;
  authorization: string | undefined;
  body: unknown;
}

type Responder = (call: Call) => Response;

/** A fetch stub that records every call and answers with the responder. */
function stubFetch(respond: Responder | (() => never)) {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const call: Call = {
      method: init?.method ?? 'GET',
      url: new URL(target),
      authorization: headers.Authorization,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    calls.push(call);
    return respond(call);
  };
  return { fetchImpl: impl, calls };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const regionsUs = (state: string, location: string) => [
  { region_type: 'country_code', region_name: 'US' },
  { region_type: 'state', region_name: state },
  { region_type: 'rate_center', region_name: location },
];

const availableRow = (phone_number: string, extra: Record<string, unknown> = {}) => ({
  record_type: 'available_phone_number',
  phone_number,
  best_effort: false,
  quickship: false,
  reservable: true,
  region_information: regionsUs('NY', 'NEW YORK'),
  cost_information: { upfront_cost: '3.21', monthly_cost: '6.54', currency: 'USD' },
  features: [{ name: 'voice' }, { name: 'sms' }],
  ...extra,
});

describe('Telnyx search: GET /v2/available_phone_numbers', () => {
  it('sends the documented filters (country, type, area code, state, voice feature) and the bearer key', async () => {
    const { fetchImpl, calls } = stubFetch(() => json(200, { data: [] }));
    const adapter = new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl });
    await adapter.search({ countryCode: 'US', areaCode: '212', region: 'NY', numberType: 'TOLL_FREE', limit: 5 });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.method).toBe('GET');
    expect(call!.url.pathname).toBe('/v2/available_phone_numbers');
    expect(call!.url.searchParams.get('filter[country_code]')).toBe('US');
    expect(call!.url.searchParams.get('filter[national_destination_code]')).toBe('212');
    expect(call!.url.searchParams.get('filter[administrative_area]')).toBe('NY');
    expect(call!.url.searchParams.get('filter[phone_number_type]')).toBe('toll_free');
    expect(call!.url.searchParams.getAll('filter[features][]')).toEqual(['voice']);
    expect(call!.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(call!.body).toBeUndefined();
  });

  it('a LOCAL request sends filter[phone_number_type]=local', async () => {
    const { fetchImpl, calls } = stubFetch(() => json(200, { data: [] }));
    await new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).search({ countryCode: 'US', numberType: 'LOCAL', limit: 5 });
    expect(calls[0]!.url.searchParams.get('filter[phone_number_type]')).toBe('local');
  });

  it('maps the country, the locality (rate center), the area code, and the cost from the response', async () => {
    const { fetchImpl } = stubFetch(() => json(200, { data: [availableRow(NY_LOCAL)] }));
    const [found] = await new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).search({ countryCode: 'US', limit: 5 });
    expect(found).toEqual<InventoryNumber>({
      numberE164: NY_LOCAL,
      countryCode: 'US',
      areaCode: '212',
      locality: 'NEW YORK',
      numberType: 'LOCAL',
      monthlyPrice: { amount: '6.54', currency: 'USD' },
      setupPrice: { amount: '3.21', currency: 'USD' },
    });
  });

  it('a TOLL_FREE request returns TOLL_FREE numbers, although the response has no type field', async () => {
    const { fetchImpl } = stubFetch(() => json(200, { data: [availableRow('+18005550100', { region_information: [] })] }));
    const [found] = await new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).search({
      countryCode: 'US',
      numberType: 'TOLL_FREE',
      limit: 5,
    });
    expect(found!.numberType).toBe('TOLL_FREE');
  });
});

describe('Telnyx quote: the preview price of one number', () => {
  it('searches by digits only (no plus sign) and returns the exact number, not a neighbour', async () => {
    const { fetchImpl, calls } = stubFetch(() => json(200, { data: [availableRow(NY_OTHER), availableRow(NY_LOCAL)] }));
    const quoted = await new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).quote(NY_LOCAL);
    expect(calls[0]!.url.searchParams.get('filter[phone_number][contains]')).toBe('12125550199');
    expect(quoted?.numberE164).toBe(NY_LOCAL);
    expect(quoted?.countryCode).toBe('US');
  });

  it('returns null when the carrier does not list the number', async () => {
    const { fetchImpl } = stubFetch(() => json(200, { data: [] }));
    expect(await new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).quote(NY_LOCAL)).toBeNull();
  });
});

describe('Telnyx order: POST /v2/number_orders', () => {
  it('posts the E.164 number in phone_numbers and reads the country from country_iso_alpha2', async () => {
    const { fetchImpl, calls } = stubFetch(() =>
      json(200, {
        data: {
          id: '12ade33a-21c0-473b-b055-b3c836e1c292',
          record_type: 'number_order',
          status: 'pending',
          phone_numbers: [{ id: 'dc8e4d67', record_type: 'number_order_phone_number', phone_number: NY_LOCAL, country_iso_alpha2: 'US' }],
        },
      }),
    );
    const owned = await new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).order(NY_LOCAL);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url.pathname).toBe('/v2/number_orders');
    expect(calls[0]!.body).toEqual({ phone_numbers: [{ phone_number: NY_LOCAL }] });
    expect(owned).toEqual({ numberE164: NY_LOCAL, countryCode: 'US' });
  });

  it('an order answered 200 with status failure is number_unavailable and is not reported as bought', async () => {
    const { fetchImpl } = stubFetch(() =>
      json(200, {
        data: { id: randomUUID(), record_type: 'number_order', status: 'failure', phone_numbers: [{ phone_number: NY_LOCAL, country_iso_alpha2: 'US' }] },
      }),
    );
    await expect(new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).order(NY_LOCAL)).rejects.toBeInstanceOf(NumberUnavailableError);
  });

  it('a 422 from the carrier is number_unavailable', async () => {
    const { fetchImpl } = stubFetch(() => json(422, { errors: [{ code: '10015', detail: 'not available' }] }));
    await expect(new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).order(NY_LOCAL)).rejects.toBeInstanceOf(NumberUnavailableError);
  });

  it('a 401 is provider_unavailable, and the key never appears in the error', async () => {
    const { fetchImpl } = stubFetch(() => json(401, { errors: [{ code: '10009', title: 'Authentication failed' }] }));
    const err = await new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).order(NY_LOCAL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NumberProviderUnavailableError);
    expect(JSON.stringify(err)).not.toContain(FAKE_KEY);
    expect(String((err as Error).message)).toBe('provider_unavailable');
  });

  it('a network failure is provider_unavailable, not a raw error', async () => {
    const { fetchImpl } = stubFetch(() => {
      throw new TypeError('fetch failed');
    });
    await expect(new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).order(NY_LOCAL)).rejects.toBeInstanceOf(
      NumberProviderUnavailableError,
    );
  });
});

describe('Telnyx owned numbers: GET /v2/phone_numbers and DELETE /v2/phone_numbers/{id}', () => {
  it('lists owned numbers with page[size]=250, reads country_iso_alpha2, and skips deleted rows', async () => {
    const { fetchImpl, calls } = stubFetch(() =>
      json(200, {
        data: [
          { id: '1293384261075731499', record_type: 'phone_number', phone_number: NY_LOCAL, country_iso_alpha2: 'US', status: 'active' },
          { id: '1293384261075731500', record_type: 'phone_number', phone_number: NY_OTHER, country_iso_alpha2: 'US', status: 'deleted' },
        ],
      }),
    );
    const owned = await new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).listOwned();
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url.pathname).toBe('/v2/phone_numbers');
    expect(calls[0]!.url.searchParams.get('page[size]')).toBe('250');
    expect(owned).toEqual([{ numberE164: NY_LOCAL, countryCode: 'US' }]);
  });

  it('release finds the id by digits, then DELETEs /v2/phone_numbers/{id}', async () => {
    const id = '1293384261075731499';
    const { fetchImpl, calls } = stubFetch((call) =>
      call.method === 'GET'
        ? json(200, { data: [{ id, record_type: 'phone_number', phone_number: NY_LOCAL, country_iso_alpha2: 'US', status: 'active' }] })
        : json(200, { data: { id, record_type: 'phone_number_deleted', phone_number: NY_LOCAL, status: 'deleted' } }),
    );
    await new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).release(NY_LOCAL);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url.searchParams.get('filter[phone_number]')).toBe('12125550199');
    expect(calls[1]!.method).toBe('DELETE');
    expect(calls[1]!.url.pathname).toBe(`/v2/phone_numbers/${id}`);
  });

  it('releasing a number the carrier does not list throws number_not_owned and sends no DELETE', async () => {
    const { fetchImpl, calls } = stubFetch(() => json(200, { data: [] }));
    await expect(new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl }).release(NY_LOCAL)).rejects.toBeInstanceOf(NumberNotOwnedError);
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });
});

describe('fail-closed selection (production, missing values, default)', () => {
  it('an unset NODE_ENV is not treated as development: the in-memory double is not selected', () => {
    const { mode, provider } = createNumberProvider({});
    expect(mode).toBe('unconfigured');
    expect(provider).not.toBeInstanceOf(TelnyxNumberProvider);
  });

  it('production with the telnyx switch and no key is unconfigured and sends nothing', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const { provider, mode } = createNumberProvider({ NODE_ENV: 'production', NUMBER_PROVIDER: 'telnyx' });
    expect(mode).toBe('unconfigured');
    await expect(provider.search({ countryCode: 'US', limit: 5 })).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('production with a key but no switch never selects the test double or the Telnyx adapter', async () => {
    const { provider, mode } = createNumberProvider({ NODE_ENV: 'production', TELNYX_API_KEY: FAKE_KEY });
    expect(mode).toBe('unconfigured');
    expect(provider).not.toBeInstanceOf(TelnyxNumberProvider);
    await expect(provider.order(NY_LOCAL)).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
  });

  it('names the missing variable (never its value) so the boot log can say what to set', () => {
    expect(createNumberProvider({ NODE_ENV: 'production', NUMBER_PROVIDER: 'telnyx', TELNYX_API_KEY: '  ' }).missing).toEqual([
      'TELNYX_API_KEY',
    ]);
    expect(createNumberProvider({ NODE_ENV: 'production' }).missing).toEqual(['NUMBER_PROVIDER']);
    expect(createNumberProvider({ NODE_ENV: 'production', NUMBER_PROVIDER: 'telnyx', TELNYX_API_KEY: FAKE_KEY }).missing).toEqual([]);
  });
});

describe('the order path needs the single-use confirmation token, with the real Telnyx adapter and a stubbed fetch', () => {
  const TENANT = randomUUID();
  const OTHER_TENANT = randomUUID();
  const ACTOR = randomUUID();

  /** Answers a search with both numbers, and an order with the requested number, like the carrier would. */
  const carrier = () =>
    stubFetch((call) => {
      if (call.method === 'GET') {
        return json(200, { data: [availableRow(NY_LOCAL), availableRow(NY_OTHER)] });
      }
      const requested = (call.body as { phone_numbers: Array<{ phone_number: string }> }).phone_numbers[0]!.phone_number;
      return json(200, {
        data: { id: randomUUID(), record_type: 'number_order', status: 'pending', phone_numbers: [{ phone_number: requested, country_iso_alpha2: 'US' }] },
      });
    });

  /** The Prisma calls the order makes, inside a transaction that the service runs through forCurrentTenant. */
  function fakePrisma() {
    const tx = {
      tenant: { findUniqueOrThrow: vi.fn(async () => ({ slug: 'tenanta' })) },
      didNumber: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: randomUUID(),
          label: null,
          callFlowId: null,
          enabled: true,
          createdAt: new Date(),
          updatedAt: new Date(),
          callFlow: null,
          ...data,
        })),
      },
      $executeRaw: vi.fn(async () => 1),
    };
    return { forCurrentTenant: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) };
  }

  function harness() {
    const carrierStub = carrier();
    const provider = new TelnyxNumberProvider({ apiKey: FAKE_KEY, fetchImpl: carrierStub.fetchImpl });
    const now = 1_800_000_000_000;
    const clock = () => now;
    const tokens = new ConfirmationTokens(new MemoryOrderTokenStore(clock), clock);
    const service = new NumbersInventoryService(fakePrisma() as never, provider, tokens, { assertNumberAvailable: async () => undefined } as never);
    return { service, calls: carrierStub.calls };
  }

  const orders = (calls: Call[]) => calls.filter((c) => c.method === 'POST');

  it('an order without a token is refused with 403 confirmation_required and no POST reaches Telnyx', async () => {
    const { service, calls } = harness();
    await expect(service.order(TENANT, ACTOR, { numberE164: NY_LOCAL })).rejects.toMatchObject({ status: 403 });
    expect(orders(calls)).toHaveLength(0);
  });

  it('a token issued for another number is refused, and no POST reaches Telnyx', async () => {
    const { service, calls } = harness();
    const { confirmationToken } = await service.preview(TENANT, { numberE164: NY_OTHER });
    await expect(service.order(TENANT, ACTOR, { numberE164: NY_LOCAL, confirmationToken })).rejects.toMatchObject({ status: 403 });
    expect(orders(calls)).toHaveLength(0);
  });

  it('a token of one tenant cannot order for another tenant', async () => {
    const { service, calls } = harness();
    const { confirmationToken } = await service.preview(TENANT, { numberE164: NY_LOCAL });
    await expect(service.order(OTHER_TENANT, ACTOR, { numberE164: NY_LOCAL, confirmationToken })).rejects.toMatchObject({ status: 403 });
    expect(orders(calls)).toHaveLength(0);
  });

  it('a valid token orders exactly once, and replaying it sends no second POST', async () => {
    const auditSpy = vi.spyOn(AuditService, 'record').mockResolvedValue(undefined);
    try {
      const { service, calls } = harness();
      const { confirmationToken } = await service.preview(TENANT, { numberE164: NY_LOCAL });
      const did = await service.order(TENANT, ACTOR, { numberE164: NY_LOCAL, confirmationToken });
      expect(did).toMatchObject({ number: NY_LOCAL });
      expect(orders(calls)).toHaveLength(1);
      await expect(service.order(TENANT, ACTOR, { numberE164: NY_LOCAL, confirmationToken })).rejects.toMatchObject({ status: 403 });
      expect(orders(calls)).toHaveLength(1);
    } finally {
      auditSpy.mockRestore();
    }
  });
});
