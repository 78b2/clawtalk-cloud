/** One fixed-window limit. `name` is part of the Redis key (`rl:<name>:<key>`), so it must be stable. */
export interface RateLimitRule {
  readonly name: string;
  /** Maximum count allowed inside one window. */
  readonly limit: number;
  readonly windowSeconds: number;
}

export type RateLimitDecision =
  | { readonly allowed: true; readonly count: number }
  | { readonly allowed: false; readonly count: number; readonly retryAfterSeconds: number };

/**
 * The Sprint 3 limits (spec 21 D12, D23, §6). Frozen here so WP1/WP3/WP5 and the tests share one table.
 * Keys passed with these rules: client IP (after TRUST_PROXY_HOPS), or the emailHash (HMAC, never a raw email).
 */
export const RATE_LIMIT_RULES = {
  /** 20 login attempts per IP per 10 min. */
  loginPerIp: { name: 'login:ip', limit: 20, windowSeconds: 600 },
  /** 5 FAILED logins per (emailHash, IP) per 15 min. Used with `reserveFailure` / `releaseFailure`. */
  loginFailuresPerEmailIp: { name: 'login:fail', limit: 5, windowSeconds: 900 },
  /**
   * 30 FAILED logins per emailHash per hour (M4: was "30 attempts", so the user's own successes no longer count).
   * Used with `reserveFailure` / `releaseFailure`, together with `loginFailuresPerEmailIp`.
   */
  loginPerEmail: { name: 'login:email', limit: 30, windowSeconds: 3600 },
  /** 60 refreshes per IP per minute. */
  refreshPerIp: { name: 'refresh:ip', limit: 60, windowSeconds: 60 },
  /** 30 WebSocket handshakes per IP per minute on `/realtime`. */
  wsHandshakePerIp: { name: 'ws:ip', limit: 30, windowSeconds: 60 },
  /** 30 invitations per tenant per hour (Sprint 4 review). */
  invitePerTenant: { name: 'invite:tenant', limit: 30, windowSeconds: 3600 },
  /** 120 PSTN originates per tenant per hour: the cost and toll-fraud guard on the outbound trunk (routing). */
  pstnOriginatePerTenant: { name: 'pstn:tenant', limit: 120, windowSeconds: 3600 },
  /** 500 outbound SMS and WhatsApp messages per tenant per hour (messaging). */
  smsSendPerTenant: { name: 'sms:send:tenant', limit: 500, windowSeconds: 3600 },
  /** 5 quote requests per IP per hour on the public site (anti-spam; the IP is stored only as a hash). */
  contactPerIp: { name: 'contact:ip', limit: 5, windowSeconds: 3600 },
  signupPerIp: { name: 'signup:ip', limit: 5, windowSeconds: 3600 },
} as const satisfies Record<string, RateLimitRule>;

/**
 * Fixed-window counters in Redis (spec 21 D12). Implemented by WP3 `RedisRateLimiter` (one Lua script).
 *
 * Interface:
 * - Window: starts at the first `consume` of a (rule, key) and lasts `windowSeconds`; later hits never extend it.
 * - `consume` adds 1 and returns `allowed: count <= limit`. Rejected hits are counted too.
 * - `peek` adds nothing and returns `allowed: count < limit` ("would one more be allowed?").
 * - `retryAfterSeconds` (>= 1) is the time left in the window: use it for `Retry-After`.
 * - `key` is opaque to the limiter: callers pass an IP or an HMAC, never PII. It may contain any characters.
 * - Fails closed: rejects with `DependencyUnavailableError('redis')` when Redis fails (callers answer 503).
 *
 * Failure counters (login, M4/L2): `reserveFailure(slots)` is ONE atomic check-and-increment over all slots.
 * If any slot already has `count >= limit` nothing is incremented and the answer is `allowed: false` (the longest
 * remaining window is the `retryAfterSeconds`). Otherwise every slot is incremented by 1 (a "pending failure") and
 * the answer is `allowed: true`. The caller then calls `releaseFailure(slots)` when the attempt did NOT fail
 * (correct password), which decrements each slot that still has a positive count. A failure keeps the reservation.
 * So N parallel attempts can never get more than `limit` verifies past a counter (no peek-then-consume gap), and a
 * crash between reserve and release counts as a failure (fails safe).
 */
export abstract class RateLimiter {
  abstract consume(rule: RateLimitRule, key: string): Promise<RateLimitDecision>;
  abstract peek(rule: RateLimitRule, key: string): Promise<RateLimitDecision>;
  abstract reserveFailure(slots: readonly RateLimitSlot[]): Promise<RateLimitDecision>;
  abstract releaseFailure(slots: readonly RateLimitSlot[]): Promise<void>;
}

/** One (rule, key) counter for `reserveFailure` / `releaseFailure`. */
export interface RateLimitSlot {
  readonly rule: RateLimitRule;
  readonly key: string;
}
