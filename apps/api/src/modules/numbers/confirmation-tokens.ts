import { createHash, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { DependencyUnavailableError } from '../../common/contracts/index.js';

/** The purchase gate: a preview issues a token that lives 5 minutes and buys exactly one number for one tenant. */
export const CONFIRMATION_TTL_SECONDS = 300;

const KEY_PREFIX = 'numbers:order-token:';
/** 32 random bytes in base64url is 43 characters. Anything else is never a token we issued. */
const TOKEN_RE = /^[A-Za-z0-9_-]{43,128}$/;

/** No token was supplied. The purchase never starts. */
export class ConfirmationRequiredError extends Error {
  constructor() {
    super('confirmation_required');
    this.name = 'ConfirmationRequiredError';
  }
}

/** The token is unknown, malformed, used, expired, or bound to another tenant or number. Deliberately one error. */
export class ConfirmationInvalidError extends Error {
  constructor() {
    super('confirmation_invalid');
    this.name = 'ConfirmationInvalidError';
  }
}

/** Key-value store with an atomic take, so a stored value can be consumed exactly once. */
export interface OrderTokenStore {
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Returns and deletes the value in one step. `null` when absent or expired. */
  take(key: string): Promise<string | null>;
}

/** In-process store for unit tests. Expiry uses the injected clock. */
export class MemoryOrderTokenStore implements OrderTokenStore {
  private readonly entries = new Map<string, { value: string; expiresAtMs: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  put(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.set(key, { value, expiresAtMs: this.now() + ttlSeconds * 1000 });
    return Promise.resolve();
  }

  take(key: string): Promise<string | null> {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry || entry.expiresAtMs <= this.now()) return Promise.resolve(null);
    return Promise.resolve(entry.value);
  }

  /** Test helper: the keys currently held (they must be hashes, never tokens). */
  keys(): string[] {
    return [...this.entries.keys()];
  }
}

/** Production store: Redis `SET ... EX` and `GETDEL` (atomic). Only the hash of a token is ever a key. */
export class RedisOrderTokenStore implements OrderTokenStore {
  constructor(private readonly redis: Redis) {}

  async put(key: string, value: string, ttlSeconds: number): Promise<void> {
    try {
      await this.redis.set(key, value, 'EX', ttlSeconds);
    } catch (err) {
      throw new DependencyUnavailableError('redis', { cause: err });
    }
  }

  async take(key: string): Promise<string | null> {
    try {
      return await this.redis.getdel(key);
    } catch (err) {
      throw new DependencyUnavailableError('redis', { cause: err });
    }
  }
}

interface StoredConfirmation {
  tenantId: string;
  numberE164: string;
  expiresAtMs: number;
}

export interface IssuedConfirmation {
  /** The bearer secret the Admin's browser sends back with the order. Shown once, never stored in plain text. */
  token: string;
  /** ISO 8601 instant after which the token is refused. */
  expiresAt: string;
}

const keyOf = (token: string) => `${KEY_PREFIX}${createHash('sha256').update(token).digest('hex')}`;

function parseStored(raw: string): StoredConfirmation | null {
  try {
    const v = JSON.parse(raw) as Partial<StoredConfirmation>;
    if (typeof v.tenantId !== 'string' || typeof v.numberE164 !== 'string' || typeof v.expiresAtMs !== 'number') return null;
    return { tenantId: v.tenantId, numberE164: v.numberE164, expiresAtMs: v.expiresAtMs };
  } catch {
    return null;
  }
}

/**
 * Issues and consumes purchase confirmation tokens (Sprint 9).
 *
 * - Single use: `consume` takes the token out of the store on every attempt, including a wrong tenant or number.
 *   A wrong attempt therefore burns the token, and the Admin previews again.
 * - Bound: the token only works for the tenant and the number it was issued for.
 * - Expiring: 300 s, checked against the stored instant as well as the store TTL.
 * - Hashed: the store key is SHA-256 of the token, so a Redis dump does not reveal a usable token.
 */
export class ConfirmationTokens {
  constructor(
    private readonly store: OrderTokenStore,
    private readonly now: () => number = Date.now,
    private readonly ttlSeconds: number = CONFIRMATION_TTL_SECONDS,
  ) {}

  async issue(tenantId: string, numberE164: string): Promise<IssuedConfirmation> {
    const token = randomBytes(32).toString('base64url');
    const expiresAtMs = this.now() + this.ttlSeconds * 1000;
    const value: StoredConfirmation = { tenantId, numberE164, expiresAtMs };
    await this.store.put(keyOf(token), JSON.stringify(value), this.ttlSeconds);
    return { token, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  async consume(token: unknown, tenantId: string, numberE164: string): Promise<void> {
    if (typeof token !== 'string' || token === '') throw new ConfirmationRequiredError();
    if (!TOKEN_RE.test(token)) throw new ConfirmationInvalidError();
    const raw = await this.store.take(keyOf(token));
    if (raw === null) throw new ConfirmationInvalidError();
    const stored = parseStored(raw);
    if (!stored) throw new ConfirmationInvalidError();
    if (stored.expiresAtMs <= this.now()) throw new ConfirmationInvalidError();
    if (stored.tenantId !== tenantId || stored.numberE164 !== numberE164) throw new ConfirmationInvalidError();
  }
}
