// Sprint 9: the Telnyx adapter is disabled unless NUMBER_PROVIDER=telnyx AND TELNYX_API_KEY is set. Nothing in this
// file reaches a carrier: fetch is spied on and must never be called.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNumberProvider } from '../../src/modules/numbers/number-provider.factory.js';
import { InMemoryNumberProvider } from '../../src/modules/numbers/in-memory-number-provider.js';
import { NumberProviderUnconfiguredError } from '../../src/modules/numbers/number-provider.port.js';
import { TelnyxNumberProvider } from '../../src/modules/numbers/telnyx-number-provider.js';

const FAKE_KEY = 'KEY-test-only-0123456789abcdef-not-a-real-telnyx-key';

const spyOnFetch = () => vi.spyOn(globalThis, 'fetch');

describe('number provider selection and the disabled Telnyx adapter (Sprint 9)', () => {
  let fetchSpy: ReturnType<typeof spyOnFetch>;

  beforeEach(() => {
    fetchSpy = spyOnFetch();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('with no NUMBER_PROVIDER the in-memory test double is selected and no network call is made', async () => {
    const { provider, mode } = createNumberProvider({ NODE_ENV: 'development' });
    expect(mode).toBe('memory');
    expect(provider).toBeInstanceOf(InMemoryNumberProvider);
    await provider.search({ countryCode: 'US', limit: 5 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('NUMBER_PROVIDER=telnyx without TELNYX_API_KEY is unconfigured: every call refuses and nothing is sent', async () => {
    const { provider, mode } = createNumberProvider({ NUMBER_PROVIDER: 'telnyx', NODE_ENV: 'development' });
    expect(mode).toBe('unconfigured');
    await expect(provider.search({ countryCode: 'US', limit: 5 })).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    await expect(provider.order('+15550100')).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    await expect(provider.listOwned()).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a whitespace-only TELNYX_API_KEY counts as no key', async () => {
    const { mode } = createNumberProvider({ NUMBER_PROVIDER: 'telnyx', TELNYX_API_KEY: '   ', NODE_ENV: 'development' });
    expect(mode).toBe('unconfigured');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('NUMBER_PROVIDER=telnyx with a key selects the Telnyx adapter, and building it sends nothing', () => {
    const { provider, mode } = createNumberProvider({ NUMBER_PROVIDER: 'telnyx', TELNYX_API_KEY: FAKE_KEY, NODE_ENV: 'development' });
    expect(mode).toBe('telnyx');
    expect(provider).toBeInstanceOf(TelnyxNumberProvider);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a key without the NUMBER_PROVIDER=telnyx switch does not enable the adapter', async () => {
    const { provider, mode } = createNumberProvider({ TELNYX_API_KEY: FAKE_KEY, NODE_ENV: 'development' });
    expect(mode).toBe('memory');
    expect(provider).not.toBeInstanceOf(TelnyxNumberProvider);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('production never falls back to the test double: no switch means unconfigured', async () => {
    const { provider, mode } = createNumberProvider({ NODE_ENV: 'production' });
    expect(mode).toBe('unconfigured');
    await expect(provider.order('+15550100')).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('an unknown NUMBER_PROVIDER value is unconfigured, and the value is not echoed', async () => {
    const { provider, mode } = createNumberProvider({ NUMBER_PROVIDER: 'twilio', NODE_ENV: 'development' });
    expect(mode).toBe('unconfigured');
    const err = await provider.search({ countryCode: 'US', limit: 5 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NumberProviderUnconfiguredError);
    expect(String((err as Error).message)).not.toContain('twilio');
  });

  it('an adapter built with an empty key refuses every method without a network call', async () => {
    const adapter = new TelnyxNumberProvider({ apiKey: '' });
    await expect(adapter.search({ countryCode: 'US', limit: 5 })).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    await expect(adapter.quote('+15550100')).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    await expect(adapter.order('+15550100')).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    await expect(adapter.release('+15550100')).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    await expect(adapter.listOwned()).rejects.toBeInstanceOf(NumberProviderUnconfiguredError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the API key never appears in an error raised by an unconfigured provider', async () => {
    const { provider } = createNumberProvider({ NUMBER_PROVIDER: 'telnyx', TELNYX_API_KEY: '', NODE_ENV: 'development' });
    const err = await provider.listOwned().catch((e: unknown) => e);
    expect(JSON.stringify(err)).not.toContain(FAKE_KEY);
  });
});
