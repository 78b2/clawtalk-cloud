// Sprint 12: Vonage signed webhooks. The Authorization header carries an HS256 JWT signed with the signature secret,
// with `payload_hash` = SHA-256 hex of the raw body, `iss` "Vonage", `iat`, `jti` and `api_key`.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyVonageSignedWebhook } from '../../src/modules/messaging/vonage-webhook-signature.js';

const SECRET = 'test-only-vonage-signature-secret-0123456789';
const API_KEY = 'abc12345';
const NOW_MS = Date.UTC(2026, 11, 3, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);
const RAW = Buffer.from(JSON.stringify({ message_uuid: 'mu-1', channel: 'sms', text: 'hello' }));

const b64url = (value: object | string): string =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

/** A Vonage-style HS256 token over RAW (unless the test overrides a claim or the header). */
function token(opts: { secret?: string; header?: object; payload?: Record<string, unknown> }): string {
  const payload = {
    iat: NOW_S,
    jti: randomUUID(),
    iss: 'Vonage',
    payload_hash: createHash('sha256').update(RAW).digest('hex'),
    api_key: API_KEY,
    ...opts.payload,
  };
  const header = opts.header ?? { alg: 'HS256', typ: 'JWT' };
  const signingInput = `${b64url(header)}.${b64url(payload)}`;
  const sig = createHmac('sha256', opts.secret ?? SECRET)
    .update(signingInput)
    .digest('base64url');
  return `${signingInput}.${sig}`;
}

const verify = (authorization: string | undefined, overrides: Partial<Parameters<typeof verifyVonageSignedWebhook>[0]> = {}) =>
  verifyVonageSignedWebhook({
    authorization,
    rawBody: RAW,
    signatureSecret: SECRET,
    apiKey: API_KEY,
    nowMs: NOW_MS,
    ...overrides,
  });

describe('Vonage signed webhook verification (Sprint 12)', () => {
  it('accepts a correctly signed request over the raw body', () => {
    expect(verify(`Bearer ${token({})}`)).toEqual({ ok: true });
  });

  it('refuses a request with no Authorization header (missing)', () => {
    expect(verify(undefined)).toEqual({ ok: false, reason: 'missing' });
    expect(verify('')).toEqual({ ok: false, reason: 'missing' });
  });

  it('refuses a non-Bearer or malformed Authorization header (bad_signature)', () => {
    expect(verify('Basic dXNlcjpwYXNz')).toEqual({ ok: false, reason: 'bad_signature' });
    expect(verify('Bearer not.a.jwt.at.all')).toEqual({ ok: false, reason: 'bad_signature' });
    expect(verify('Bearer abc')).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses a token signed with another secret (forged)', () => {
    expect(verify(`Bearer ${token({ secret: 'attacker-secret-attacker-secret-0000' })}`)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses an unsigned token (alg none) and an RS256 header (algorithm confusion)', () => {
    const payload = {
      iat: NOW_S,
      jti: randomUUID(),
      iss: 'Vonage',
      payload_hash: createHash('sha256').update(RAW).digest('hex'),
      api_key: API_KEY,
    };
    const none = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(payload)}.`;
    expect(verify(`Bearer ${none}`)).toEqual({ ok: false, reason: 'bad_signature' });
    const rs = token({ header: { alg: 'RS256', typ: 'JWT' } });
    expect(verify(`Bearer ${rs}`)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses a body that changed after signing (payload_hash mismatch)', () => {
    const tampered = Buffer.from(JSON.stringify({ message_uuid: 'mu-1', channel: 'sms', text: 'send money' }));
    expect(verify(`Bearer ${token({})}`, { rawBody: tampered })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses a request older than 300 seconds (stale) and one dated more than 300 seconds ahead', () => {
    expect(verify(`Bearer ${token({ payload: { iat: NOW_S - 301 } })}`)).toEqual({ ok: false, reason: 'stale' });
    expect(verify(`Bearer ${token({ payload: { iat: NOW_S + 301 } })}`)).toEqual({ ok: false, reason: 'stale' });
  });

  it('accepts a request exactly at the 300 second edge', () => {
    expect(verify(`Bearer ${token({ payload: { iat: NOW_S - 300 } })}`)).toEqual({ ok: true });
  });

  it('refuses a token whose exp has passed (stale)', () => {
    expect(verify(`Bearer ${token({ payload: { exp: NOW_S - 1 } })}`)).toEqual({ ok: false, reason: 'stale' });
  });

  it('refuses an issuer other than Vonage', () => {
    expect(verify(`Bearer ${token({ payload: { iss: 'someone-else' } })}`)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses a token without a jti', () => {
    expect(verify(`Bearer ${token({ payload: { jti: undefined } })}`)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses an api_key that is not our account when the account key is configured', () => {
    expect(verify(`Bearer ${token({ payload: { api_key: 'otheracct' } })}`)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(verify(`Bearer ${token({ payload: { api_key: 'otheracct' } })}`, { apiKey: null })).toEqual({ ok: true });
  });

  it('fails closed when no signature secret is configured', () => {
    expect(verify(`Bearer ${token({})}`, { signatureSecret: null })).toEqual({ ok: false, reason: 'no_secret' });
    expect(verify(`Bearer ${token({})}`, { signatureSecret: '' })).toEqual({ ok: false, reason: 'no_secret' });
  });
});
