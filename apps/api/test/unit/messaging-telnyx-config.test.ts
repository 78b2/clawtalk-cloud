// Sprint 12 (Telnyx): the MESSAGING_PROVIDER=telnyx switch. The switch needs its key, profile id and the Telnyx public key;
// anything missing is a boot error that names keys only. The legacy MESSAGING_SMS_PROVIDER=telnyx path keeps working.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MessagingConfigError, loadMessagingConfig } from '../../src/modules/messaging/messaging.config.js';
import { createMessagingProviders } from '../../src/modules/messaging/messaging-providers.js';
import { TelnyxMessagingAdapter } from '../../src/modules/messaging/telnyx-messaging.adapter.js';

const KEY = 'KEY-SENTINEL-telnyx-config-only';
const PROFILE = '40019f2a-0000-4000-8000-000000000001';
const PUBLIC_KEY_B64 = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
const MALFORMED_KEY = `NOT-A-KEY-SENTINEL-${'x'.repeat(8)}`;

const full = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  MESSAGING_PROVIDER: 'telnyx',
  TELNYX_API_KEY: KEY,
  TELNYX_MESSAGING_PROFILE_ID: PROFILE,
  TELNYX_PUBLIC_KEY: PUBLIC_KEY_B64,
  ...over,
});

function errorOf(fn: () => unknown): MessagingConfigError {
  try {
    fn();
  } catch (e) {
    if (e instanceof MessagingConfigError) return e;
    throw e;
  }
  throw new Error('expected a MessagingConfigError');
}

describe('Telnyx messaging switch (Sprint 12)', () => {
  it('is off by default: no Telnyx send config and no Telnyx webhook verifier', () => {
    const cfg = loadMessagingConfig({});
    expect(cfg.telnyx).toBeNull();
    expect(cfg.telnyxWebhook).toBeNull();
    expect(cfg.sms.kind).toBe('disabled');
    expect(cfg.whatsapp.kind).toBe('disabled');
  });

  it('MESSAGING_PROVIDER=telnyx with none of its keys is a boot error naming all three keys only', () => {
    const err = errorOf(() => loadMessagingConfig({ MESSAGING_PROVIDER: 'telnyx' }));
    expect(err.keys).toEqual(['TELNYX_API_KEY', 'TELNYX_MESSAGING_PROFILE_ID', 'TELNYX_PUBLIC_KEY']);
  });

  it('MESSAGING_PROVIDER=telnyx without the public key is a boot error (inbound could never be verified)', () => {
    const err = errorOf(() => loadMessagingConfig(full({ TELNYX_PUBLIC_KEY: undefined })));
    expect(err.keys).toEqual(['TELNYX_PUBLIC_KEY']);
  });

  it('a public key that is not a 32-byte Ed25519 key is a boot error naming TELNYX_PUBLIC_KEY, not the value', () => {
    const err = errorOf(() => loadMessagingConfig(full({ TELNYX_PUBLIC_KEY: MALFORMED_KEY })));
    expect(err.keys).toEqual(['TELNYX_PUBLIC_KEY']);
    expect(err.message).not.toContain(MALFORMED_KEY);
  });

  it('the boot error never echoes the API key value', () => {
    const err = errorOf(() => loadMessagingConfig(full({ TELNYX_MESSAGING_PROFILE_ID: undefined, TELNYX_PUBLIC_KEY: MALFORMED_KEY })));
    expect(err.message).not.toContain(KEY);
    expect(err.message).not.toContain(MALFORMED_KEY);
  });

  it('an explicit SMS or WhatsApp switch conflicts with MESSAGING_PROVIDER=telnyx and names that key', () => {
    const err = errorOf(() => loadMessagingConfig(full({ MESSAGING_SMS_PROVIDER: 'telnyx' })));
    expect(err.keys).toEqual(['MESSAGING_SMS_PROVIDER']);
    const meta = errorOf(() =>
      loadMessagingConfig(
        full({ MESSAGING_WHATSAPP_PROVIDER: 'meta', META_WHATSAPP_ACCESS_TOKEN: 'x', META_WHATSAPP_PHONE_NUMBER_ID: '1234567890' }),
      ),
    );
    expect(meta.keys).toEqual(['MESSAGING_WHATSAPP_PROVIDER']);
  });

  it('with all keys present, both channels use the Telnyx adapter and the webhook verifier is configured', () => {
    const cfg = loadMessagingConfig(full());
    expect(cfg.sms.kind).toBe('telnyx');
    expect(cfg.whatsapp.kind).toBe('telnyx');
    expect(cfg.telnyx).toEqual({ apiKey: KEY, messagingProfileId: PROFILE });
    expect(cfg.telnyxWebhook).not.toBeNull();
    expect(cfg.vonage).toBeNull();
  });

  it('the Vonage switch is unchanged: it still needs its own three keys', () => {
    const err = errorOf(() => loadMessagingConfig({ MESSAGING_PROVIDER: 'vonage' }, () => ''));
    expect(err.keys).toEqual(['VONAGE_API_SECRET', 'VONAGE_APPLICATION_ID', 'VONAGE_PRIVATE_KEY_PATH']);
  });
});

describe('Legacy MESSAGING_SMS_PROVIDER=telnyx path (Sprint 10 behaviour, unchanged)', () => {
  it('still needs only the API key and profile id, and still builds the SMS adapter', () => {
    const cfg = loadMessagingConfig({ MESSAGING_SMS_PROVIDER: 'telnyx', TELNYX_API_KEY: KEY, TELNYX_MESSAGING_PROFILE_ID: PROFILE });
    expect(cfg.sms.kind).toBe('telnyx');
    expect(cfg.whatsapp.kind).toBe('disabled');
    expect(cfg.telnyx).toEqual({ apiKey: KEY, messagingProfileId: PROFILE });
    expect(cfg.telnyxWebhook).toBeNull();
  });
});

describe('Provider registry with the Telnyx switch (Sprint 12)', () => {
  it('builds one Telnyx adapter that serves both channels, and sends through the injected fetch only', async () => {
    const http = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ data: { id: 'telnyx-1' } }), { status: 200 })));
    const registry = createMessagingProviders(loadMessagingConfig(full()), http);
    expect(registry.forChannel('SMS')).toBeInstanceOf(TelnyxMessagingAdapter);
    expect(registry.forChannel('WHATSAPP')).toBe(registry.forChannel('SMS'));
    await expect(
      registry.forChannel('SMS').send({ channel: 'SMS', from: '+17735550002', to: '+13125550001', body: 'hi', clientRef: 'ref-1' }),
    ).resolves.toEqual({ providerMessageId: 'telnyx-1' });
    expect(http).toHaveBeenCalledTimes(1);
    expect(String((http.mock.calls[0] as unknown[])[0])).toBe('https://api.telnyx.com/v2/messages');
  });

  it('with only the legacy SMS switch, WhatsApp stays disabled and makes no call', async () => {
    const http = vi.fn(() => Promise.reject(new Error('network must not be reached in tests')));
    const registry = createMessagingProviders(
      loadMessagingConfig({ MESSAGING_SMS_PROVIDER: 'telnyx', TELNYX_API_KEY: KEY, TELNYX_MESSAGING_PROFILE_ID: PROFILE }),
      http,
    );
    expect(registry.forChannel('SMS')).toBeInstanceOf(TelnyxMessagingAdapter);
    await expect(
      registry.forChannel('WHATSAPP').send({ channel: 'WHATSAPP', from: '+17735550002', to: '+13125550001', body: 'hi', clientRef: 'r' }),
    ).rejects.toMatchObject({ name: 'ProviderUnavailableError' });
    expect(http).not.toHaveBeenCalled();
  });
});
