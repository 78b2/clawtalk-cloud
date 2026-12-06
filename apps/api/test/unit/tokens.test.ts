// Spec 21 D8 & §11.1 Tokens (U) — AccessTokenVerifier (`typ:'access'`, `sid`, HS256, iss, aud, exp, UUID tenantId).
//
// CONTRACT (QA, Sprint 3) for WP2 (`apps/api/src/modules/auth/access-token.verifier.ts`):
// - Exports `VerifiedAccessToken` (`{ sub, tenantId, role, sid }`) and `AccessTokenVerifier`:
//     constructor(jwt: JwtService)
//     verify(token: string): Promise<VerifiedAccessToken>  // throws UnauthorizedException on any failure
// - Contract for WP1 (`AccessTokenService` or `JwtService.signAsync`): signs `{ sub, tenantId, role, sid, typ: 'access' }`.
import { createHmac, randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { describe, expect, it } from 'vitest';
import { AccessTokenVerifier } from '../../src/modules/auth/access-token.verifier.js';
import { TEST_JWT_AUDIENCE, TEST_JWT_ISSUER, TEST_JWT_SECRET } from '../helpers/env.js';

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

function signRaw(header: Record<string, unknown>, payload: Record<string, unknown>, secret: string | null, alg = 'sha256'): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  if (secret === null) return `${h}.${p}.`;
  return `${h}.${p}.${createHmac(alg, secret).update(`${h}.${p}`).digest('base64url')}`;
}

function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: randomUUID(),
    tenantId: randomUUID(),
    role: 'AGENT',
    sid: randomUUID(),
    typ: 'access',
    iss: TEST_JWT_ISSUER,
    aud: TEST_JWT_AUDIENCE,
    iat: now(),
    exp: now() + 900,
    ...overrides,
  };
}

describe('3 AccessTokenVerifier (D8, L9)', () => {
  const jwt = new JwtService({
    secret: TEST_JWT_SECRET,
    signOptions: { algorithm: 'HS256', expiresIn: '15m', issuer: TEST_JWT_ISSUER, audience: TEST_JWT_AUDIENCE },
    verifyOptions: { algorithms: ['HS256'], issuer: TEST_JWT_ISSUER, audience: TEST_JWT_AUDIENCE },
  });
  const verifier = new AccessTokenVerifier(jwt);

  it('accepts a valid access token carrying `typ: "access"` and `sid`', async () => {
    const claims = validClaims({ role: 'SUPERVISOR' });
    const token = signRaw({ alg: 'HS256', typ: 'JWT' }, claims, TEST_JWT_SECRET);
    const verified = await verifier.verify(token);
    expect(verified).toEqual({
      sub: claims.sub,
      tenantId: claims.tenantId,
      role: 'SUPERVISOR',
      sid: claims.sid,
    });
  });

  it('rejects missing `typ`, `typ: "refresh"`, or any other `typ`', async () => {
    const noTyp = validClaims();
    delete noTyp.typ;
    for (const payload of [noTyp, validClaims({ typ: 'refresh' }), validClaims({ typ: 'id' }), validClaims({ typ: 123 })]) {
      const token = signRaw({ alg: 'HS256', typ: 'JWT' }, payload, TEST_JWT_SECRET);
      await expect(verifier.verify(token)).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('rejects `alg: none` and `HS512` even with the right secret', async () => {
    const claims = validClaims();
    await expect(verifier.verify(signRaw({ alg: 'none', typ: 'JWT' }, claims, null))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(verifier.verify(signRaw({ alg: 'HS512', typ: 'JWT' }, claims, TEST_JWT_SECRET, 'sha512'))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects wrong `iss` or `aud`', async () => {
    await expect(
      verifier.verify(signRaw({ alg: 'HS256', typ: 'JWT' }, validClaims({ iss: 'other' }), TEST_JWT_SECRET)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      verifier.verify(signRaw({ alg: 'HS256', typ: 'JWT' }, validClaims({ aud: 'other' }), TEST_JWT_SECRET)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects an expired token', async () => {
    const expired = signRaw({ alg: 'HS256', typ: 'JWT' }, validClaims({ iat: now() - 1800, exp: now() - 10 }), TEST_JWT_SECRET);
    await expect(verifier.verify(expired)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects non-UUID `tenantId`, missing/non-UUID `sid`, or unknown `role`', async () => {
    for (const bad of [
      validClaims({ tenantId: 'not-a-uuid' }),
      validClaims({ tenantId: '' }),
      validClaims({ sid: 'not-a-uuid' }),
      validClaims({ sid: undefined }),
      validClaims({ role: 'SUPERUSER' }),
    ]) {
      await expect(verifier.verify(signRaw({ alg: 'HS256', typ: 'JWT' }, bad, TEST_JWT_SECRET))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }
  });
});
