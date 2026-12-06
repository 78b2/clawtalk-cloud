// Spec 21 D9, D10 & §11.1 Refresh token format, parser, hash and `decideRefresh()` table (U).
//
// CONTRACT (QA, Sprint 3) for WP1 (`apps/api/src/modules/auth/refresh-token.ts`):
// - Pure module (no DB/Nest imports).
// - Exports:
//     REFRESH_TOKEN_RACE_WINDOW_MS = 10_000
//     generateRefreshToken(tenantId: TenantId): { raw: string; secret: string; hash: Buffer }
//       // raw = `v1.${tenantId}.${43-char base64url of 32 random bytes}`; hash = sha256(secret)
//     parseRefreshToken(raw: string): { tenantId: TenantId; secret: string; hash: Buffer } | null
//     hashRefreshSecret(secret: string): Buffer
//     decideRefresh(state: {
//       expiresAt: Date;
//       usedAt: Date | null;
//       replacedBy: string | null;
//       successorUsedAt: Date | null;
//       sessionRevokedAt: Date | null;
//       sessionAbsoluteExpiresAt: Date;
//     }, now: Date): 'rotate' | 'race' | 'reuse' | 'invalid'
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { TenantId } from '../../src/database/tenant-id.js';
import {
  REFRESH_TOKEN_RACE_WINDOW_MS,
  decideRefresh,
  generateRefreshToken,
  hashRefreshSecret,
  parseRefreshToken,
} from '../../src/modules/auth/refresh-token.js';

describe('3 refresh-token (D9, D10)', () => {
  const tid = randomUUID() as TenantId;

  it('generates `v1.<uuid>.<43 b64url>` and hashes the secret with SHA-256 (32 bytes)', () => {
    const a = generateRefreshToken(tid);
    const b = generateRefreshToken(tid);
    expect(a.raw).not.toBe(b.raw);
    expect(a.raw).toMatch(new RegExp(`^v1\\.${tid}\\.[A-Za-z0-9_-]{43}$`));
    expect(a.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.hash).toBeInstanceOf(Buffer);
    expect(a.hash.byteLength).toBe(32);
    expect(a.hash.equals(createHash('sha256').update(a.secret).digest())).toBe(true);
    expect(hashRefreshSecret(a.secret).equals(a.hash)).toBe(true);
  });

  it('`parseRefreshToken` accepts valid tokens and rejects malformed values', () => {
    const gen = generateRefreshToken(tid);
    const parsed = parseRefreshToken(gen.raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.tenantId).toBe(tid);
    expect(parsed!.secret).toBe(gen.secret);
    expect(parsed!.hash.equals(gen.hash)).toBe(true);

    for (const bad of [
      '',
      `v2.${tid}.${gen.secret}`,
      `v1.not-a-uuid.${gen.secret}`,
      `v1.${tid}.${gen.secret.slice(0, 42)}`,
      `v1.${tid}.${gen.secret}a`,
      `v1.${tid}.${gen.secret.slice(0, 42)}=`,
      `v1.${tid}.${gen.secret.slice(0, 42)}+`,
      `v1.${tid}.${gen.secret}.extra`,
      `v1.${tid}`,
    ]) {
      expect(parseRefreshToken(bad), bad).toBeNull();
    }
  });

  it('`decideRefresh` follows the D10 state table', () => {
    expect(REFRESH_TOKEN_RACE_WINDOW_MS).toBe(10_000);
    const now = new Date('2026-11-25T12:00:00.000Z');
    const future = new Date(now.getTime() + 60_000);
    const past = new Date(now.getTime() - 1);
    const base = {
      expiresAt: future,
      usedAt: null as Date | null,
      replacedBy: null as string | null,
      successorUsedAt: null as Date | null,
      sessionRevokedAt: null as Date | null,
      sessionAbsoluteExpiresAt: new Date(now.getTime() + 3_600_000),
    };

    // Fresh -> rotate
    expect(decideRefresh(base, now)).toBe('rotate');

    // Used <= 10 s with successor unused -> race (boundary 0 ms and exactly 10,000 ms)
    expect(decideRefresh({ ...base, usedAt: now, replacedBy: 'succ-1' }, now)).toBe('race');
    expect(decideRefresh({ ...base, usedAt: new Date(now.getTime() - 10_000), replacedBy: 'succ-1' }, now)).toBe('race');

    // Used > 10 s -> reuse
    expect(decideRefresh({ ...base, usedAt: new Date(now.getTime() - 10_001), replacedBy: 'succ-1' }, now)).toBe('reuse');

    // Successor already used (even within 10 s) -> reuse
    expect(decideRefresh({ ...base, usedAt: new Date(now.getTime() - 1_000), replacedBy: 'succ-1', successorUsedAt: now }, now)).toBe(
      'reuse',
    );

    // Used without recorded successor -> reuse
    expect(decideRefresh({ ...base, usedAt: new Date(now.getTime() - 1_000), replacedBy: null }, now)).toBe('reuse');

    // Expired, revoked, or past absolute expiry -> invalid
    expect(decideRefresh({ ...base, expiresAt: now }, now)).toBe('invalid');
    expect(decideRefresh({ ...base, expiresAt: past }, now)).toBe('invalid');
    expect(decideRefresh({ ...base, sessionRevokedAt: past }, now)).toBe('invalid');
    expect(decideRefresh({ ...base, sessionAbsoluteExpiresAt: now }, now)).toBe('invalid');
    expect(decideRefresh({ ...base, sessionAbsoluteExpiresAt: past }, now)).toBe('invalid');
    // Revoked session wins even over a previously used token
    expect(decideRefresh({ ...base, usedAt: new Date(now.getTime() - 5_000), replacedBy: 'succ-1', sessionRevokedAt: past }, now)).toBe(
      'invalid',
    );
  });
});
