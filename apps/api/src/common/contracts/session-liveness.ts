import type { UserRole } from '@azidtalk/shared-types';
import type { Prisma } from '../../generated/prisma/client.js';

/**
 * "Is this login Session still live?" (spec 21 §6). Implemented by WP1 (auth). Used by WP3
 * `GET /telephony/credentials` and the WP5 `/realtime` gateway.
 *
 * Interface:
 * - `tx` is a tenant transaction (`prisma.forCurrentTenant(tx => ...)` or `prisma.withTenant(id, tx => ...)`);
 *   the lookup runs through RLS inside it, so a session of another tenant is simply not live.
 * - Live = an `auth_sessions` row with this id exists, `revoked_at IS NULL` and `absolute_expires_at > now()`.
 * - The row is read `FOR SHARE`: a concurrent revoke (logout, reuse) waits until the caller's transaction ends,
 *   so work done in the same transaction after `true` cannot race a logout (spec 21 §12 "the live-session check
 *   wins"). Keep the rest of that transaction short.
 * - A non-UUID `sessionId` returns `false` (no query error). Database errors propagate unchanged.
 */
export abstract class SessionLiveness {
  abstract isLive(tx: Prisma.TransactionClient, sessionId: string): Promise<boolean>;

  /**
   * One query for the global `AuthGuard` (L1): the session `sessionId` is live (as above) AND belongs to `userId`,
   * and returns that user's CURRENT role and status plus its tenant's status from the database; `null` otherwise
   * (unknown, revoked, expired, other user, other tenant, or non-UUID ids).
   * Unlike `isLive` this takes NO row lock: the guard's transaction ends before the handler runs, so a lock would
   * protect nothing. Handlers whose work must not race a logout (`/telephony/credentials`) still call `isLive`
   * inside their own transaction.
   */
  abstract liveSessionUser(tx: Prisma.TransactionClient, sessionId: string, userId: string): Promise<LiveSessionUser | null>;
}

/** The database's view of an authenticated request's user (L1). */
export interface LiveSessionUser {
  readonly role: UserRole;
  readonly userStatus: string;
  readonly tenantStatus: string;
}
