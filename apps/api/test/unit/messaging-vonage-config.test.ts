// Sprint 12: the Vonage switch. MESSAGING_PROVIDER=vonage plus its three secrets enables the adapter; anything less is a
// boot error that names keys only. Signature verification for Vonage webhooks is independent of the send switch.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MessagingConfigError, loadMessagingConfig } from '../../src/modules/messaging/messaging.config.js';
import { createMessagingProviders } from '../../src/modules/messaging/messaging-providers.js';
import { VonageMessagesAdapter } from '../../src/modules/messaging/vonage-messages.adapter.js';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const APP_ID = '11111111-2222-4333-8444-555555555555';
const KEY_PATH = 'C:\\secrets\\vonage-private-key-SENTINEL-PATH.key';
const VALUE_SENTINEL = 'SENTINEL-VALUE-DO-NOT-LOG-q7w8';

const full = (over: Record<string, string | undefined> = {}) => ({
  MESSAGING_PROVIDER: 'vonage',
  VONAGE_API_SECRET: VALUE_SENTINEL,
  VONAGE_APPLICATION_ID: APP_ID,
  VONAGE_PRIVATE_KEY_PATH: KEY_PATH,
  ...over,
});

const readKey = () => privateKey;

function errorOf(fn: () => unknown): MessagingConfigError {
  try {
    fn();
  } catch (e) {
    if (e instanceof MessagingConfigError) return e;
    throw e;
  }
  throw new Error('expected MessagingConfigError');
}

describe('Vonage configuration (Sprint 12)', () => {
  it('is off by default: no Vonage config, no key file read, no webhook verifier', () => {
    const read = vi.fn(readKey);
    const cfg = loadMessagingConfig({}, read);
    expect(cfg.vonage).toBeNull();
    expect(cfg.vonageWebhook).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('MESSAGING_PROVIDER=vonage with none of the three secrets is a boot error naming the keys only', () => {
    const err = errorOf(() => loadMessagingConfig({ MESSAGING_PROVIDER: 'vonage' }, readKey));
    expect(err.keys).toEqual(['VONAGE_API_SECRET', 'VONAGE_APPLICATION_ID', 'VONAGE_PRIVATE_KEY_PATH']);
    expect(err.message).not.toContain(VALUE_SENTINEL);
  });

  it('a missing single secret names only that key', () => {
    const err = errorOf(() => loadMessagingConfig(full({ VONAGE_API_SECRET: undefined }), readKey));
    expect(err.keys).toEqual(['VONAGE_API_SECRET']);
  });

  it('with all three present, both channels use the Vonage adapter and the key is read from the path', () => {
    const read = vi.fn(readKey);
    const cfg = loadMessagingConfig(full(), read);
    expect(read).toHaveBeenCalledWith(KEY_PATH);
    expect(cfg.sms).toEqual({ kind: 'vonage' });
    expect(cfg.whatsapp).toEqual({ kind: 'vonage' });
    expect(cfg.vonage).toMatchObject({ applicationId: APP_ID });
  });

  it('a key file that cannot be read is a boot error naming VONAGE_PRIVATE_KEY_PATH, not the path', () => {
    const err = errorOf(() =>
      loadMessagingConfig(full(), () => {
        throw new Error(`ENOENT: no such file ${KEY_PATH}`);
      }),
    );
    expect(err.keys).toEqual(['VONAGE_PRIVATE_KEY_PATH']);
    expect(err.message).not.toContain(KEY_PATH);
  });

  it('a file that is not an RSA private key is a boot error naming VONAGE_PRIVATE_KEY_PATH', () => {
    const err = errorOf(() => loadMessagingConfig(full(), () => 'this is not a key'));
    expect(err.keys).toEqual(['VONAGE_PRIVATE_KEY_PATH']);
  });

  it('an application id that is not a UUID is refused and the key names only VONAGE_APPLICATION_ID', () => {
    const err = errorOf(() => loadMessagingConfig(full({ VONAGE_APPLICATION_ID: `bad-${VALUE_SENTINEL}` }), readKey));
    expect(err.keys).toEqual(['VONAGE_APPLICATION_ID']);
    expect(err.message).not.toContain(VALUE_SENTINEL);
  });

  it('an unknown MESSAGING_PROVIDER value is refused', () => {
    const err = errorOf(() => loadMessagingConfig({ MESSAGING_PROVIDER: 'twilio' }, readKey));
    expect(err.keys).toEqual(['MESSAGING_PROVIDER']);
  });

  it('MESSAGING_PROVIDER=vonage conflicts with an explicit Telnyx or Meta switch (boot error naming the switch)', () => {
    const err = errorOf(() =>
      loadMessagingConfig(full({ MESSAGING_SMS_PROVIDER: 'telnyx', TELNYX_API_KEY: 'k', TELNYX_MESSAGING_PROFILE_ID: 'p' }), readKey),
    );
    expect(err.keys).toEqual(['MESSAGING_SMS_PROVIDER']);
    const err2 = errorOf(() => loadMessagingConfig(full({ MESSAGING_WHATSAPP_PROVIDER: 'meta' }), readKey));
    expect(err2.keys).toEqual(['MESSAGING_WHATSAPP_PROVIDER']);
  });

  it('the webhook verifier is enabled by VONAGE_SIGNATURE_SECRET alone, even when sending is off', () => {
    const cfg = loadMessagingConfig({ VONAGE_SIGNATURE_SECRET: 'vonage-signature-secret-value-0123' });
    expect(cfg.vonage).toBeNull();
    expect(cfg.vonageWebhook).toEqual({ signatureSecret: 'vonage-signature-secret-value-0123', apiKey: null });
  });

  it('VONAGE_API_KEY, when set, is the account key the signed webhook must carry', () => {
    const cfg = loadMessagingConfig({ VONAGE_SIGNATURE_SECRET: 'vonage-signature-secret-value-0123', VONAGE_API_KEY: 'abc12345' });
    expect(cfg.vonageWebhook).toEqual({ signatureSecret: 'vonage-signature-secret-value-0123', apiKey: 'abc12345' });
  });

  it('createMessagingProviders builds the Vonage adapter for both channels and makes no call while building', () => {
    const http = vi.fn(() => Promise.reject(new Error('network must not be reached')));
    const providers = createMessagingProviders(loadMessagingConfig(full(), readKey), http);
    expect(providers.forChannel('SMS')).toBeInstanceOf(VonageMessagesAdapter);
    expect(providers.forChannel('WHATSAPP')).toBeInstanceOf(VonageMessagesAdapter);
    expect(http).not.toHaveBeenCalled();
  });
});
