// Sprint 12 (vault 38): the Vonage Numbers adapter. Disabled unless NUMBER_PROVIDER=vonage AND VONAGE_API_KEY AND
// VONAGE_API_SECRET are set. Every request goes through a stubbed fetch; no test reaches Vonage, and no test buys,
// cancels or pays for a number. The key and secret below are test-only constants.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNumberProvider } from '../../src/modules/numbers/number-provider.factory.js';
import {
  NumberNotOwnedError,
  NumberProviderUnavailableError,
  NumberProviderUnconfiguredError,
  NumberUnavailableError,
} from '../../src/modules/numbers/number-provider.port.js';
import { VonageNumberProvider } from '../../src/modules/numbers/vonage-number-provider.js';

const FAKE_KEY = 'vonage-key-test-only';
const FAKE_SECRET = 'vonage-secret-test-only-0123456789abcdef';
const EXPECTED_AUTH = `Basic ${Buffer.from(`${FAKE_KEY}:${FAKE_SECRET}`, 'utf8').toString('base64')}`;
const VONAGE_ENV = { NODE_ENV: 'development', NUMBER_PROVIDER: 'vonage', VONAGE_API_KEY: FAKE_KEY, VONAGE_API_SECRET: FAKE_SECRET };

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const urlOf = (input: Parameters<typeof fetch>[0]): URL =>
  new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

/** The form body of a request, or '' when the request has none. The adapter only sends form strings. */
const formBody = (init: RequestInit | undefined): string => (typeof init?.body === 'string' ? init.body : '');

/** A stubbed fetch that answers by URL and method. Nothing leaves the process. */
function routedFetch(route: (url: URL, init: RequestInit) => { status: number; body: unknown }) {
  return vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const answer = route(urlOf(input), init ?? {});
    return json(answer.status, answer.body);
  });
}

function adapter(fetchImpl: typeof fetch): VonageNumberProvider {
  return new VonageNumberProvider({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET, fetchImpl });
}

const spyOnFetch = () => vi.spyOn(globalThis, 'fetch');

describe('Vonage number provider selection (Sprint 12)', () => {
  let fetchSpy: ReturnType<typeof spyOnFetch>;

  beforeEach(() => {
    fetchSpy = spyOnFetch();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('NUMBER_PROVIDER=vonage with a key and a secret selects the adapter, and building it sends nothing', () => {
    const { provider, mode } = createNumberProvider(VONAGE_ENV);
    expect(mode).toBe('vonage');
    expect(provider).toBeInstanceOf(VonageNumberProvider);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the vonage switch is allowed in production when both credentials are set', () => {
    const { mode } = createNumberProvider({ ...VONAGE_ENV, NODE_ENV: 'production' });
    expect(mode).toBe('vonage');
  });

  it('a missing key, a missing secret or a blank secret is unconfigured: every call refuses and nothing is sent', async () => {
    const variants = [
      { ...VONAGE_ENV, VONAGE_API_SECRET: undefined },
      { ...VONAGE_ENV, VONAGE_API_SECRET: '   ' },
      { ...VONAGE_ENV, VONAGE_API_KEY: undefined },
    ];
    for (const env of variants) {
      const { provider, mode } = createNumberProvider(env);
      expect(mode).toBe('unconfigured');
      await expect(provider.search({ countryCode: 'US', limit: 5 })).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
      await expect(provider.quote('+14155550100')).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
      await expect(provider.order('+14155550100')).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
      await expect(provider.release('+14155550100')).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
      const err = await provider.listOwned().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NumberProviderUnconfiguredError);
      expect(JSON.stringify(err)).not.toContain(FAKE_SECRET);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the key and secret without the vonage switch do not enable the adapter', () => {
    const { provider, mode } = createNumberProvider({ ...VONAGE_ENV, NUMBER_PROVIDER: undefined });
    expect(mode).toBe('memory');
    expect(provider).not.toBeInstanceOf(VonageNumberProvider);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('an adapter built with empty credentials refuses every method without a network call', async () => {
    const empty = new VonageNumberProvider({ apiKey: '', apiSecret: '' });
    await expect(empty.search({ countryCode: 'US', limit: 5 })).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    await expect(empty.listOwned()).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('VonageNumberProvider search (GET /number/search)', () => {
  it('sends basic auth, the country, the voice feature, the landline type and a start-with pattern; never the secret in the URL', async () => {
    const fetchMock = routedFetch(() => ({
      status: 200,
      body: {
        count: 2,
        numbers: [
          { country: 'US', msisdn: '14155550100', type: 'landline', cost: '0.80', features: ['VOICE'] },
          { country: 'US', msisdn: '14155550101', type: 'landline', cost: 'not-a-price', features: ['VOICE'] },
        ],
      },
    }));

    const rows = await adapter(fetchMock).search({ countryCode: 'US', prefix: '1415', numberType: 'LOCAL', limit: 5 });

    expect(rows).toEqual([
      {
        numberE164: '+14155550100',
        countryCode: 'US',
        areaCode: '415',
        locality: null,
        numberType: 'LOCAL',
        monthlyPrice: { amount: '0.80', currency: 'EUR' },
        setupPrice: { amount: '0.00', currency: 'EUR' },
      },
    ]);
    const [input, init] = fetchMock.mock.calls[0]!;
    const url = urlOf(input);
    expect(url.pathname).toBe('/number/search');
    expect(url.origin).toBe('https://rest.nexmo.com');
    expect(url.searchParams.get('country')).toBe('US');
    expect(url.searchParams.get('type')).toBe('landline');
    expect(url.searchParams.get('features')).toBe('VOICE');
    expect(url.searchParams.get('pattern')).toBe('1415');
    expect(url.searchParams.get('search_pattern')).toBe('0');
    expect(url.searchParams.get('size')).toBe('5');
    expect((init?.headers as Record<string, string>)['Authorization']).toBe(EXPECTED_AUTH);
    expect(url.href).not.toContain(FAKE_SECRET);
    expect(url.href).not.toContain(FAKE_KEY);
  });

  it('an area code becomes the country calling code plus the area code as the pattern', async () => {
    const fetchMock = routedFetch(() => ({ status: 200, body: { count: 0, numbers: [] } }));
    await adapter(fetchMock).search({ countryCode: 'US', areaCode: '415', limit: 10 });
    expect(urlOf(fetchMock.mock.calls[0]![0]).searchParams.get('pattern')).toBe('1415');
  });

  it('toll-free search uses the toll-free line type and maps the result to TOLL_FREE', async () => {
    const fetchMock = routedFetch(() => ({
      status: 200,
      body: { count: 1, numbers: [{ country: 'US', msisdn: '18005550199', type: 'landline-toll-free', cost: '2.00' }] },
    }));
    const rows = await adapter(fetchMock).search({ countryCode: 'US', numberType: 'TOLL_FREE', limit: 5 });
    expect(urlOf(fetchMock.mock.calls[0]![0]).searchParams.get('type')).toBe('landline-toll-free');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ numberE164: '+18005550199', numberType: 'TOLL_FREE', monthlyPrice: { amount: '2.00' } });
  });

  it('a 401 answer becomes provider_unavailable, and the error carries no provider detail or secret', async () => {
    const fetchMock = routedFetch(() => ({ status: 401, body: { 'error-code': '401', 'error-code-label': 'Authentication failed' } }));
    const err = await adapter(fetchMock)
      .search({ countryCode: 'US', limit: 5 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NumberProviderUnavailableError);
    expect((err as Error).message).toBe('provider_unavailable');
    expect(JSON.stringify(err)).not.toContain(FAKE_SECRET);
  });

  it('a network failure becomes provider_unavailable and the secret never reaches the error', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error(`socket reset while using ${FAKE_SECRET}`));
    const err = await adapter(fetchMock)
      .search({ countryCode: 'US', limit: 5 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NumberProviderUnavailableError);
    expect(JSON.stringify(err)).not.toContain(FAKE_SECRET);
  });
});

describe('VonageNumberProvider quote (preview)', () => {
  it('returns the exact number when the start-with search finds it, and null when it does not', async () => {
    const fetchMock = routedFetch((url) => {
      const pattern = url.searchParams.get('pattern');
      if (pattern === '14155550100') {
        return { status: 200, body: { count: 1, numbers: [{ country: 'US', msisdn: '14155550100', type: 'landline', cost: '0.80' }] } };
      }
      return { status: 200, body: { count: 0, numbers: [] } };
    });
    const v = adapter(fetchMock);
    expect((await v.quote('+14155550100'))?.numberE164).toBe('+14155550100');
    expect(await v.quote('+14155559999')).toBeNull();
  });

  it('a Canadian number is found on the second NANP try, and the same instance then buys it as CA', async () => {
    const fetchMock = routedFetch((url) => {
      if (url.pathname === '/number/buy') return { status: 200, body: { 'error-code': '200', 'error-code-label': 'success' } };
      const country = url.searchParams.get('country');
      if (country === 'CA') {
        return { status: 200, body: { count: 1, numbers: [{ country: 'CA', msisdn: '14165550100', type: 'landline', cost: '1.10' }] } };
      }
      return { status: 200, body: { count: 0, numbers: [] } };
    });
    const v = adapter(fetchMock);
    const quoted = await v.quote('+14165550100');
    expect(quoted).toMatchObject({ numberE164: '+14165550100', countryCode: 'CA' });

    await v.order('+14165550100');
    const buy = fetchMock.mock.calls.find((c) => urlOf(c[0]).pathname === '/number/buy')!;
    expect(new URLSearchParams(formBody(buy[1])).get('country')).toBe('CA');
  });
});

describe('VonageNumberProvider order (POST /number/buy)', () => {
  it('posts the country and msisdn as a form; error-code 200 is the only success', async () => {
    const fetchMock = routedFetch(() => ({ status: 200, body: { 'error-code': '200', 'error-code-label': 'success' } }));
    const owned = await adapter(fetchMock).order('+14155550100');
    expect(owned).toEqual({ numberE164: '+14155550100', countryCode: 'US' });

    const [input, init] = fetchMock.mock.calls[0]!;
    expect(urlOf(input).pathname).toBe('/number/buy');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect((init?.headers as Record<string, string>)['Authorization']).toBe(EXPECTED_AUTH);
    const form = new URLSearchParams(formBody(init));
    expect(form.get('country')).toBe('US');
    expect(form.get('msisdn')).toBe('14155550100');
  });

  it('a carrier refusal (a non-200 error-code) is number_unavailable', async () => {
    const fetchMock = routedFetch(() => ({ status: 200, body: { 'error-code': '420', 'error-code-label': 'Number not available' } }));
    await expect(adapter(fetchMock).order('+14155550100')).rejects.toBeInstanceOf(NumberUnavailableError);
  });

  it('an authentication failure at purchase is provider_unavailable, not a refusal of the number', async () => {
    const fetchMock = routedFetch(() => ({ status: 401, body: { 'error-code': '401' } }));
    await expect(adapter(fetchMock).order('+14155550100')).rejects.toBeInstanceOf(NumberProviderUnavailableError);
  });

  it('a number whose country cannot be resolved is refused as unavailable, without any network call', async () => {
    const fetchMock = routedFetch(() => ({ status: 200, body: { 'error-code': '200' } }));
    await expect(adapter(fetchMock).order('+8001234567')).rejects.toBeInstanceOf(NumberUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('VonageNumberProvider release (POST /number/cancel)', () => {
  it('finds the owned number, cancels it in its own country; a number the account does not own is NumberNotOwnedError', async () => {
    const fetchMock = routedFetch((url) => {
      if (url.pathname === '/account/numbers') {
        const pattern = url.searchParams.get('pattern');
        return pattern === '447700900123'
          ? { status: 200, body: { count: 1, numbers: [{ country: 'GB', msisdn: '447700900123', type: 'landline' }] } }
          : { status: 200, body: { count: 0, numbers: [] } };
      }
      return { status: 200, body: { 'error-code': '200', 'error-code-label': 'success' } };
    });
    const v = adapter(fetchMock);

    await v.release('+447700900123');
    const cancel = fetchMock.mock.calls.find((c) => urlOf(c[0]).pathname === '/number/cancel')!;
    const form = new URLSearchParams(formBody(cancel[1]));
    expect(form.get('country')).toBe('GB');
    expect(form.get('msisdn')).toBe('447700900123');

    const before = fetchMock.mock.calls.length;
    await expect(v.release('+14075559999')).rejects.toBeInstanceOf(NumberNotOwnedError);
    const newCalls = fetchMock.mock.calls.slice(before).map((c) => urlOf(c[0]).pathname);
    expect(newCalls).not.toContain('/number/cancel');
  });

  it('a refused cancel is provider_unavailable', async () => {
    const fetchMock = routedFetch((url) =>
      url.pathname === '/account/numbers'
        ? { status: 200, body: { count: 1, numbers: [{ country: 'US', msisdn: '14155550100' }] } }
        : { status: 200, body: { 'error-code': '500', 'error-code-label': 'Internal error' } },
    );
    await expect(adapter(fetchMock).release('+14155550100')).rejects.toBeInstanceOf(NumberProviderUnavailableError);
  });
});

describe('VonageNumberProvider listOwned (GET /account/numbers)', () => {
  it('pages through the account until the reported count is reached (52 numbers: a full page of 50, then 2)', async () => {
    const all = Array.from({ length: 52 }, (_, i) => ({ country: 'US', msisdn: `1415555${String(i).padStart(4, '0')}`, type: 'landline' }));
    const fetchMock = routedFetch((url) => {
      const index = Number(url.searchParams.get('index'));
      const size = Number(url.searchParams.get('size'));
      return { status: 200, body: { count: all.length, numbers: all.slice((index - 1) * size, index * size) } };
    });
    const owned = await adapter(fetchMock).listOwned();
    expect(owned).toHaveLength(52);
    expect(owned[0]).toEqual({ numberE164: '+14155550000', countryCode: 'US' });
    expect(owned[51]).toEqual({ numberE164: '+14155550051', countryCode: 'US' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(urlOf(fetchMock.mock.calls[1]![0]).searchParams.get('index')).toBe('2');
  });

  it('a short final page with a GB number keeps the country the carrier reports', async () => {
    const fetchMock = routedFetch(() => ({
      status: 200,
      body: { count: 1, numbers: [{ country: 'GB', msisdn: '447700900123', type: 'landline' }] },
    }));
    expect(await adapter(fetchMock).listOwned()).toEqual([{ numberE164: '+447700900123', countryCode: 'GB' }]);
  });

  it('a listing that is still incomplete after the page cap fails instead of returning a partial list', async () => {
    const fetchMock = routedFetch(() => ({
      status: 200,
      body: {
        count: 100000,
        numbers: Array.from({ length: 50 }, (_, i) => ({ country: 'US', msisdn: `1415555${String(i).padStart(4, '0')}` })),
      },
    }));
    await expect(adapter(fetchMock).listOwned()).rejects.toBeInstanceOf(NumberProviderUnavailableError);
  });
});
