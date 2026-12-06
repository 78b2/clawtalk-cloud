import { createHash, randomBytes } from 'node:crypto';
import { parseTenantId, type TenantId, tenantIdSchema } from '../../database/tenant-id.js';

/** Grace window allowing concurrent tab refreshes without falsely triggering token reuse revocation (D10). */
export const REFRESH_TOKEN_RACE_WINDOW_MS = 10_000;

const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const TOKEN_RE = /^v1\.([^.]+)\.([^.]+)$/;

export interface GeneratedRefreshToken {
  raw: string;
  secret: string;
  hash: Buffer;
}

export interface ParsedRefreshToken {
  tenantId: TenantId;
  secret: string;
  hash: Buffer;
}

export interface RefreshTokenState {
  expiresAt: Date;
  usedAt: Date | null;
  replacedBy: string | null;
  successorUsedAt: Date | null;
  sessionRevokedAt: Date | null;
  sessionAbsoluteExpiresAt: Date;
}

export type RefreshDecision = 'rotate' | 'race' | 'reuse' | 'invalid';

export function hashRefreshSecret(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

export function generateRefreshToken(tenantId: TenantId): GeneratedRefreshToken {
  const validTenantId = parseTenantId(tenantId);
  const secret = randomBytes(32).toString('base64url');
  return {
    raw: `v1.${validTenantId}.${secret}`,
    secret,
    hash: hashRefreshSecret(secret),
  };
}

export function parseRefreshToken(raw: string): ParsedRefreshToken | null {
  if (typeof raw !== 'string') return null;
  const match = TOKEN_RE.exec(raw);
  if (!match) return null;
  const tenantParsed = tenantIdSchema.safeParse(match[1]);
  if (!tenantParsed.success) return null;
  const secret = match[2]!;
  if (!SECRET_RE.test(secret)) return null;
  return {
    tenantId: tenantParsed.data,
    secret,
    hash: hashRefreshSecret(secret),
  };
}

/**
 * Pure D10 rotation/race/reuse decision function.
 * Revoked/expired states always resolve `'invalid'` even on a previously used token.
 */
export function decideRefresh(state: RefreshTokenState, now: Date): RefreshDecision {
  const nowMs = now.getTime();
  if (state.sessionRevokedAt !== null) return 'invalid';
  if (state.expiresAt.getTime() <= nowMs) return 'invalid';
  if (state.sessionAbsoluteExpiresAt.getTime() <= nowMs) return 'invalid';

  if (state.usedAt === null) {
    return 'rotate';
  }
  // A negative age (used_at a few ms "after" now: clock read before a lock wait, or skew) is still inside the
  // window. Treating it as reuse would log out a user whose two tabs refreshed at once (D10).
  const ageMs = nowMs - state.usedAt.getTime();
  if (ageMs <= REFRESH_TOKEN_RACE_WINDOW_MS && state.replacedBy !== null && state.successorUsedAt === null) {
    return 'race';
  }
  return 'reuse';
}
