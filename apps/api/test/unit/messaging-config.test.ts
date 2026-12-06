// Sprint 10: messaging configuration. Providers are disabled by default; a real adapter needs its env switch AND its
// credentials; nothing reaches the network while the switches are off. Error messages name keys, never values.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessagingConfigError, loadMessagingConfig } from '../../src/modules/messaging/messaging.config.js';
import { ProviderUnavailableError } from '../../src/modules/messaging/messaging.provider.js';
import { createMessagingProviders } from '../../src/modules/messaging/messaging-providers.js';

const SECRET = 'test-only-messaging-webhook-secret-0123456789';
const SECRET_VALUE_SENTINEL = 'SENTINEL-NOT-A-SECRET-x9y8z7';

describe('messaging configuration (Sprint 10)', () => {
  it('defaults to no webhook secret and both providers disabled', () => {
    const cfg = loadMessagingConfig({});
    expect(cfg.webhookSecret).toBeNull();
    expect(cfg.sms).toEqual({ kind: 'disabled' });
    expect(cfg.whatsapp).toEqual({ kind: 'disabled' });
  });

  it('reads the webhook secret from the environment and requires at least 32 characters', () => {
    expect(loadMessagingConfig({ MESSAGING_WEBHOOK_SECRET: SECRET }).webhookSecret).toBe(SECRET);
    let err: unknown;
    try {
      loadMessagingConfig({ MESSAGING_WEBHOOK_SECRET: 'short' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MessagingConfigError);
    expect((err as MessagingConfigError).keys).toEqual(['MESSAGING_WEBHOOK_SECRET']);
    expect((err as Error).message).not.toContain('short');
  });

  it('refuses an unknown provider switch value and names the key only', () => {
    let err: unknown;
    try {
      loadMessagingConfig({ MESSAGING_SMS_PROVIDER: `twilio-${SECRET_VALUE_SENTINEL}` });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MessagingConfigError);
    expect((err as MessagingConfigError).keys).toEqual(['MESSAGING_SMS_PROVIDER']);
    expect((err as Error).message).not.toContain(SECRET_VALUE_SENTINEL);
  });

  it('an enabled SMS adapter without its credential is a boot error (names TELNYX_API_KEY, not the value)', () => {
    let err: unknown;
    try {
      loadMessagingConfig({ MESSAGING_SMS_PROVIDER: 'telnyx', TELNYX_MESSAGING_PROFILE_ID: 'profile-1' });
    } catch (e) {
      err = e;
    }
    expect((err as MessagingConfigError).keys).toEqual(['TELNYX_API_KEY']);
  });

  it('an enabled WhatsApp adapter without its credentials is a boot error', () => {
    let err: unknown;
    try {
      loadMessagingConfig({ MESSAGING_WHATSAPP_PROVIDER: 'meta', META_WHATSAPP_PHONE_NUMBER_ID: '1234567890' });
    } catch (e) {
      err = e;
    }
    expect((err as MessagingConfigError).keys).toEqual(['META_WHATSAPP_ACCESS_TOKEN']);
  });

  it('switch on plus credentials selects the real adapter (configuration only, no call is made)', () => {
    const cfg = loadMessagingConfig({
      MESSAGING_SMS_PROVIDER: 'telnyx',
      TELNYX_API_KEY: SECRET_VALUE_SENTINEL,
      TELNYX_MESSAGING_PROFILE_ID: 'profile-1',
      MESSAGING_WHATSAPP_PROVIDER: 'meta',
      META_WHATSAPP_ACCESS_TOKEN: SECRET_VALUE_SENTINEL,
      META_WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    });
    expect(cfg.sms.kind).toBe('telnyx');
    expect(cfg.whatsapp.kind).toBe('meta');
    expect(cfg.whatsapp).toMatchObject({ apiVersion: 'v21.0' });
  });
});

describe('messaging providers are disabled by default (Sprint 10)', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('network must not be reached in tests'))),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a disabled channel refuses to send with ProviderUnavailableError and never touches the network', async () => {
    const providers = createMessagingProviders(loadMessagingConfig({}));
    await expect(
      providers.forChannel('SMS').send({ channel: 'SMS', from: '+15550100', to: '+15550199', body: 'hi', clientRef: 'm-1' }),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
    await expect(
      providers.forChannel('WHATSAPP').send({ channel: 'WHATSAPP', from: '+15550100', to: '+15550199', body: 'hi', clientRef: 'm-2' }),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});
