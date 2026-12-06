import { Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import {
  DependencyUnavailableError,
  type RateLimitDecision,
  type RateLimitRule,
  type RateLimitSlot,
  RateLimiter,
} from '../common/contracts/index.js';

const CONSUME_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

const PEEK_LUA = `
local raw = redis.call('GET', KEYS[1])
local count = tonumber(raw) or 0
local ttl = redis.call('TTL', KEYS[1])
if ttl < 1 then
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

// KEYS[i] = counter i; ARGV[2i-1] = limit i, ARGV[2i] = window i. Check every slot first; only if none is full,
// increment all of them (one script = atomic, so parallel attempts cannot all pass a check). Returns
// {allowed(1|0), count, ttl}: on a block, the count and remaining window of the slot with the longest window left.
const RESERVE_FAILURE_LUA = `
local blockedTtl = -1
local blockedCount = 0
for i = 1, #KEYS do
  local limit = tonumber(ARGV[2 * i - 1])
  local window = tonumber(ARGV[2 * i])
  local c = tonumber(redis.call('GET', KEYS[i])) or 0
  if c >= limit then
    local ttl = redis.call('TTL', KEYS[i])
    if ttl < 1 then
      ttl = window
    end
    if ttl > blockedTtl then
      blockedTtl = ttl
      blockedCount = c
    end
  end
end
if blockedTtl >= 0 then
  return { 0, blockedCount, blockedTtl }
end
for i = 1, #KEYS do
  local window = tonumber(ARGV[2 * i])
  local c = redis.call('INCR', KEYS[i])
  if c == 1 or redis.call('TTL', KEYS[i]) < 1 then
    redis.call('EXPIRE', KEYS[i], window)
  end
end
return { 1, 0, 0 }
`;

// Undo one reservation per slot. DECR keeps the key's TTL (the window is not extended); a missing key (window
// already over) or a zero count is left alone.
const RELEASE_FAILURE_LUA = `
for i = 1, #KEYS do
  local c = tonumber(redis.call('GET', KEYS[i]))
  if c and c > 0 then
    redis.call('DECR', KEYS[i])
  end
end
return 1
`;

/**
 * Fixed-window Redis rate limiter backed by atomic Lua scripts (spec 21 D12).
 * Fails closed with `DependencyUnavailableError('redis')` if Redis is unreachable or returns malformed data.
 */
@Injectable()
export class RedisRateLimiter extends RateLimiter {
  constructor(private readonly redis: Redis) {
    super();
  }

  private redisKey(rule: RateLimitRule, key: string): string {
    return `rl:${rule.name}:${key}`;
  }

  private async runPairScript(lua: string, rule: RateLimitRule, key: string): Promise<[number, number]> {
    try {
      const res = await this.redis.eval(lua, 1, this.redisKey(rule, key), String(rule.windowSeconds));
      if (!Array.isArray(res) || res.length < 2) {
        throw new Error('Malformed Redis rate limiter reply');
      }
      const count = Number(res[0]);
      const ttl = Number(res[1]);
      if (!Number.isFinite(count) || !Number.isFinite(ttl)) {
        throw new Error('Non-numeric Redis rate limiter reply');
      }
      return [count, Math.max(1, ttl)];
    } catch (err) {
      if (err instanceof DependencyUnavailableError) throw err;
      throw new DependencyUnavailableError('redis', { cause: err });
    }
  }

  override async consume(rule: RateLimitRule, key: string): Promise<RateLimitDecision> {
    const [count, ttl] = await this.runPairScript(CONSUME_LUA, rule, key);
    if (count <= rule.limit) {
      return { allowed: true, count };
    }
    return { allowed: false, count, retryAfterSeconds: ttl };
  }

  override async peek(rule: RateLimitRule, key: string): Promise<RateLimitDecision> {
    const [count, ttl] = await this.runPairScript(PEEK_LUA, rule, key);
    if (count < rule.limit) {
      return { allowed: true, count };
    }
    return { allowed: false, count, retryAfterSeconds: ttl };
  }

  override async reserveFailure(slots: readonly RateLimitSlot[]): Promise<RateLimitDecision> {
    if (slots.length === 0) return { allowed: true, count: 0 };
    const keys = slots.map((s) => this.redisKey(s.rule, s.key));
    const args = slots.flatMap((s) => [String(s.rule.limit), String(s.rule.windowSeconds)]);
    try {
      const res = await this.redis.eval(RESERVE_FAILURE_LUA, keys.length, ...keys, ...args);
      if (!Array.isArray(res) || res.length < 3) throw new Error('Malformed Redis rate limiter reply');
      const [allowed, count, ttl] = res.map(Number) as [number, number, number];
      if (![allowed, count, ttl].every(Number.isFinite)) throw new Error('Non-numeric Redis rate limiter reply');
      if (allowed === 1) return { allowed: true, count };
      return { allowed: false, count, retryAfterSeconds: Math.max(1, ttl) };
    } catch (err) {
      if (err instanceof DependencyUnavailableError) throw err;
      throw new DependencyUnavailableError('redis', { cause: err });
    }
  }

  override async releaseFailure(slots: readonly RateLimitSlot[]): Promise<void> {
    if (slots.length === 0) return;
    const keys = slots.map((s) => this.redisKey(s.rule, s.key));
    try {
      await this.redis.eval(RELEASE_FAILURE_LUA, keys.length, ...keys);
    } catch (err) {
      throw new DependencyUnavailableError('redis', { cause: err });
    }
  }
}
