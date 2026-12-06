// Sprint 12: the Vonage application JWT (RS256, signed with the application private key). Keys are generated per run.
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { VONAGE_JWT_TTL_SECONDS, signVonageApplicationJwt } from '../../src/modules/messaging/vonage-auth.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const APP_ID = '11111111-2222-4333-8444-555555555555';
const NOW_MS = Date.UTC(2026, 11, 3, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);

function decode(token: string) {
  const [h, p, s] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(h!, 'base64url').toString('utf8')) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(p!, 'base64url').toString('utf8')) as Record<string, unknown>,
    signingInput: `${h}.${p}`,
    signature: Buffer.from(s!, 'base64url'),
  };
}

describe('Vonage application JWT (Sprint 12)', () => {
  it('uses a five-minute lifetime', () => {
    expect(VONAGE_JWT_TTL_SECONDS).toBe(300);
  });

  it('signs with RS256 and typ JWT, and the signature verifies under the application public key', () => {
    const token = signVonageApplicationJwt({ applicationId: APP_ID, privateKeyPem: privateKey, nowMs: NOW_MS });
    const { header, signingInput, signature } = decode(token);
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(signingInput);
    expect(verifier.verify(publicKey, signature)).toBe(true);
  });

  it('carries exactly iat, jti, application_id and exp, with exp five minutes after iat', () => {
    const { payload } = decode(signVonageApplicationJwt({ applicationId: APP_ID, privateKeyPem: privateKey, nowMs: NOW_MS }));
    expect(Object.keys(payload).sort()).toEqual(['application_id', 'exp', 'iat', 'jti']);
    expect(payload.application_id).toBe(APP_ID);
    expect(payload.iat).toBe(NOW_S);
    expect(payload.exp).toBe(NOW_S + 300);
    expect(typeof payload.jti).toBe('string');
  });

  it('uses a fresh jti for every token', () => {
    const a = decode(signVonageApplicationJwt({ applicationId: APP_ID, privateKeyPem: privateKey, nowMs: NOW_MS })).payload.jti;
    const b = decode(signVonageApplicationJwt({ applicationId: APP_ID, privateKeyPem: privateKey, nowMs: NOW_MS })).payload.jti;
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('refuses to sign with a value that is not an RSA private key', () => {
    expect(() => signVonageApplicationJwt({ applicationId: APP_ID, privateKeyPem: 'not-a-key', nowMs: NOW_MS })).toThrow();
  });
});
