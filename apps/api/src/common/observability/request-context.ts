import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac } from 'node:crypto';

/**
 * Per-request facts the audit trail stamps on every row written during the request (spec 39). Set by
 * `RequestContextMiddleware` before the guards run, read by `AuditService.record`. Outside an HTTP request it is absent,
 * and the audit row gets null for both fields.
 */
export interface RequestContextStore {
  /** The client's `X-Request-Id` when it matches the grammar below, otherwise a generated UUID. */
  readonly requestId: string;
  /** HMAC-SHA256 (lower-case hex) of the client address, or null when the address is unknown. Never the address. */
  readonly ipHash: string | null;
}

const als = new AsyncLocalStorage<RequestContextStore>();

const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const IPV4_MAPPED_PREFIX = '::ffff:';
const AUDIT_IP_KEY_LABEL = 'azidtalk/audit-ip-hash/v1';

/**
 * Accepts a client request id only when it is 8 to 64 characters of letters, digits and hyphens. Anything else (a
 * header array, a space, a CR or LF) is refused, so a client can never inject a header or a log line through it.
 */
export function parseRequestId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return REQUEST_ID_RE.test(value) ? value : undefined;
}

/**
 * The key for the IP hash, derived from the JWT secret (which is already required and at least 32 characters). The
 * label separates this key from every other use of that secret. Rotating JWT_SECRET changes the hashes, so IP hashes
 * from before a rotation do not match after it. That is acceptable for an IP hash, which is correlation only.
 */
export function deriveAuditIpKey(jwtSecret: string): Buffer {
  return createHmac('sha256', jwtSecret).update(AUDIT_IP_KEY_LABEL).digest();
}

/** Strips the IPv4-mapped prefix, so `::ffff:203.0.113.7` and `203.0.113.7` hash the same. */
function normalizeIp(ip: string): string {
  return ip.startsWith(IPV4_MAPPED_PREFIX) ? ip.slice(IPV4_MAPPED_PREFIX.length) : ip;
}

/** Keyed hash of a client address, so the audit trail can correlate one client without storing its address. */
export function hashClientIp(key: Buffer, ip: string | undefined): string | null {
  if (!ip) return null;
  return createHmac('sha256', key).update(normalizeIp(ip)).digest('hex');
}

export function runWithRequestContext<T>(store: RequestContextStore, fn: () => T): T {
  return als.run(store, fn);
}

export function currentRequestContext(): RequestContextStore | undefined {
  return als.getStore();
}
