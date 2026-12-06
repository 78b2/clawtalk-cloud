/**
 * SIP User format: `<tenant slug>-<extension>` (L-a; enforced by the `sip_user_is_slug_ext` CHECK).
 * Contracts validate with this before touching Redis or a channel.
 */
export const SIP_USER_RE = /^[a-z0-9]{3,20}-[0-9]{3,6}$/;

/**
 * Revokes every Ephemeral SIP Credential of one SIP User issued up to now (spec 21 D1-D6; ADR-0002 amendment).
 *
 * Implemented by WP3 `RevocationService` (Redis, Lua). Used by logout and refresh-token reuse (WP1).
 *
 * Interface (everything a caller must know):
 * - Effect: `revoked:<sipUser>` becomes the integer `cutoff = max(existing, now + SIP_CREDENTIAL_TTL_SECONDS)`
 *   (unix seconds) with `EXAT cutoff + 60`. The value only ever rises, so concurrent or repeated calls are safe
 *   and idempotent. Kamailio rejects a credential whose username expiry is `<= cutoff` (403).
 * - Credentials issued AFTER the call get an expiry `> cutoff` (the issuer reads the cutoff, D2), so the same
 *   User can log straight back in.
 * - Live registrations are not removed; a revoked binding dies at its next re-REGISTER (<= 300 s, D4).
 * - Returns the effective cutoff (unix seconds).
 * - Rejects with `DependencyUnavailableError('redis')` when Redis fails; nothing is retried. Rejects with a
 *   `TypeError` (before any I/O) when `sipUser` does not match {@link SIP_USER_RE}.
 */
export abstract class SipRevoker {
  abstract revoke(sipUser: string): Promise<number>;
}
