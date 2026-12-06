// Mints JWTs for the guard tests with node:crypto only (independent of @nestjs/jwt, so a bug there can't
// make both the minting and the verification wrong in the same way). Test infrastructure only.
import { createHmac, randomUUID } from 'node:crypto';
import { TEST_JWT_AUDIENCE, TEST_JWT_ISSUER, TEST_JWT_SECRET } from './env.js';

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');

export interface Claims {
  sub?: string;
  tenantId?: string;
  role?: string;
  sid?: string;
  typ?: string;
  iss?: string;
  aud?: string;
  iat?: number;
  exp?: number;
  [k: string]: unknown;
}

function encode(header: Record<string, unknown>, claims: Claims, secret: string | null, hmacAlg = 'sha256'): string {
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(claims));
  if (secret === null) return `${head}.${body}.`;
  const sig = createHmac(hmacAlg, secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

const now = () => Math.floor(Date.now() / 1000);

export function baseClaims(overrides: Claims = {}): Claims {
  return {
    sub: randomUUID(),
    tenantId: randomUUID(),
    role: 'AGENT',
    sid: randomUUID(),
    typ: 'access',
    iss: TEST_JWT_ISSUER,
    aud: TEST_JWT_AUDIENCE,
    iat: now(),
    exp: now() + 15 * 60,
    ...overrides,
  };
}

export const mint = {
  /** HS256, right secret, right iss/aud, `typ: 'access'`, `sid`, 15 min. */
  valid: (c: Claims = baseClaims()) => encode({ alg: 'HS256', typ: 'JWT' }, c, TEST_JWT_SECRET),
  /** Sprint 1 style token without a `typ` claim (must be rejected in Sprint 3 per D8 / L9). */
  withoutTyp: (c: Claims = baseClaims()) => {
    const copy = { ...c };
    delete copy.typ;
    return encode({ alg: 'HS256', typ: 'JWT' }, copy, TEST_JWT_SECRET);
  },
  /** Refresh-typed JWT replay (must be rejected by AccessTokenVerifier). */
  refreshTyp: (c: Claims = baseClaims()) => encode({ alg: 'HS256', typ: 'JWT' }, { ...c, typ: 'refresh' }, TEST_JWT_SECRET),
  wrongSecret: (c: Claims = baseClaims()) => encode({ alg: 'HS256', typ: 'JWT' }, c, 'a-completely-different-secret-of-sufficient-length'),
  /** Unsigned token: `alg: none`, empty signature. */
  algNone: (c: Claims = baseClaims()) => encode({ alg: 'none', typ: 'JWT' }, c, null),
  /** Correct secret but HS512 — the verifier must only accept HS256. */
  hs512: (c: Claims = baseClaims()) => encode({ alg: 'HS512', typ: 'JWT' }, c, TEST_JWT_SECRET, 'sha512'),
  expired: (c: Claims = baseClaims({ iat: now() - 3600, exp: now() - 60 })) => encode({ alg: 'HS256', typ: 'JWT' }, c, TEST_JWT_SECRET),
  wrongIssuer: (c: Claims = baseClaims({ iss: 'evil-issuer' })) => encode({ alg: 'HS256', typ: 'JWT' }, c, TEST_JWT_SECRET),
  wrongAudience: (c: Claims = baseClaims({ aud: 'evil-audience' })) => encode({ alg: 'HS256', typ: 'JWT' }, c, TEST_JWT_SECRET),
};
