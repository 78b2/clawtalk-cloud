// Sprint 12 (Telnyx): Ed25519 webhook verification. Telnyx signs `telnyx-timestamp + '|' + raw body` with the account key
// and sends the signature base64 in `telnyx-signature-ed25519`. The key pair below is generated per run; nothing leaves
// the process.
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseTelnyxPublicKey, verifyTelnyxSignedWebhook } from '../../src/modules/messaging/telnyx-webhook-signature.js';

const pair = generateKeyPairSync('ed25519');
const PUBLIC_KEY_B64 = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
const other = generateKeyPairSync('ed25519');

const NOW_MS = Date.UTC(2026, 11, 3, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);
const RAW = Buffer.from(JSON.stringify({ data: { id: randomUUID(), event_type: 'message.received' } }));

/** Telnyx's scheme: an Ed25519 signature over `<timestamp>|<raw body>`, base64. */
function signedBy(privateKey: typeof pair.privateKey, raw: Buffer, timestamp: string): string {
  return sign(null, Buffer.concat([Buffer.from(`${timestamp}|`), raw]), privateKey).toString('base64');
}

const publicKey = parseTelnyxPublicKey(PUBLIC_KEY_B64);

const verify = (overrides: Partial<Parameters<typeof verifyTelnyxSignedWebhook>[0]> = {}) =>
  verifyTelnyxSignedWebhook({
    signature: signedBy(pair.privateKey, RAW, String(NOW_S)),
    timestamp: String(NOW_S),
    rawBody: RAW,
    publicKey,
    nowMs: NOW_MS,
    ...overrides,
  });

describe('Telnyx public key parsing (Sprint 12)', () => {
  it('accepts the base64 of exactly 32 raw Ed25519 public key bytes', () => {
    expect(parseTelnyxPublicKey(PUBLIC_KEY_B64)).not.toBeNull();
  });

  it('refuses a key that is not 32 bytes, empty text, or garbage', () => {
    expect(parseTelnyxPublicKey(Buffer.alloc(31, 7).toString('base64'))).toBeNull();
    expect(parseTelnyxPublicKey(Buffer.alloc(33, 7).toString('base64'))).toBeNull();
    expect(parseTelnyxPublicKey('')).toBeNull();
    expect(parseTelnyxPublicKey('not a key !!')).toBeNull();
  });
});

describe('Telnyx signed webhook verification (Sprint 12)', () => {
  it('accepts a request signed over timestamp|raw body with the account key', () => {
    expect(verify()).toEqual({ ok: true });
  });

  it('accepts a timestamp exactly 300 seconds old, and one exactly 300 seconds ahead', () => {
    const past = String(NOW_S - 300);
    const future = String(NOW_S + 300);
    expect(verify({ timestamp: past, signature: signedBy(pair.privateKey, RAW, past) })).toEqual({ ok: true });
    expect(verify({ timestamp: future, signature: signedBy(pair.privateKey, RAW, future) })).toEqual({ ok: true });
  });

  it('refuses a request with no signature or no timestamp (missing)', () => {
    expect(verify({ signature: undefined })).toEqual({ ok: false, reason: 'missing' });
    expect(verify({ signature: '' })).toEqual({ ok: false, reason: 'missing' });
    expect(verify({ timestamp: undefined })).toEqual({ ok: false, reason: 'missing' });
    expect(verify({ timestamp: '' })).toEqual({ ok: false, reason: 'missing' });
  });

  it('refuses a timestamp that is not a plain Unix-seconds integer (missing)', () => {
    expect(verify({ timestamp: 'yesterday' })).toEqual({ ok: false, reason: 'missing' });
    expect(verify({ timestamp: '1.5' })).toEqual({ ok: false, reason: 'missing' });
  });

  it('fails closed when no public key is configured (no_secret)', () => {
    expect(verify({ publicKey: null })).toEqual({ ok: false, reason: 'no_secret' });
  });

  it('refuses a signature made by another key (forged)', () => {
    expect(verify({ signature: signedBy(other.privateKey, RAW, String(NOW_S)) })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses a body that changed after it was signed', () => {
    const tampered = Buffer.from(JSON.stringify({ data: { id: 'changed', event_type: 'message.received' } }));
    expect(verify({ rawBody: tampered })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses a signature that covers the body alone (the timestamp is part of the signed string)', () => {
    expect(verify({ signature: sign(null, RAW, pair.privateKey).toString('base64') })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses a timestamp header that does not match the one that was signed', () => {
    expect(verify({ timestamp: String(NOW_S - 1) })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses a signature that is not a 64-byte Ed25519 signature', () => {
    expect(verify({ signature: Buffer.from('short').toString('base64') })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses a request older than 300 seconds, even when correctly signed (stale)', () => {
    const old = String(NOW_S - 301);
    expect(verify({ timestamp: old, signature: signedBy(pair.privateKey, RAW, old) })).toEqual({ ok: false, reason: 'stale' });
  });

  it('refuses a request dated more than 300 seconds ahead, even when correctly signed (stale)', () => {
    const ahead = String(NOW_S + 301);
    expect(verify({ timestamp: ahead, signature: signedBy(pair.privateKey, RAW, ahead) })).toEqual({ ok: false, reason: 'stale' });
  });

  it('accepts the raw body as a string as well as a Buffer, over the same bytes', () => {
    expect(verify({ rawBody: RAW.toString('utf8') })).toEqual({ ok: true });
  });
});
