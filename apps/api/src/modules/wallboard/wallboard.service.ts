import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { TenantId } from '../../database/tenant-id.js';
import { REDIS_CLIENT } from '../../redis/redis.constants.js';
import { classifyQueueCall, summarize, utcDay, type QueueCall } from './wallboard.stats.js';
import type { WallboardMetrics } from '@azidtalk/shared-types';

/** Counters live two days; the waiting set forgets calls older than this (a crashed call never leaves a ghost). */
const DAY_TTL_SECONDS = 2 * 24 * 60 * 60;
const MAX_WAIT_MS = 2 * 60 * 60 * 1000;

const waitKey = (tenantId: TenantId) => `wb:wait:t:${tenantId}`;
const dayKey = (tenantId: TenantId, now: Date) => `wb:day:t:${tenantId}:${utcDay(now)}`;

/**
 * Live queue numbers in Redis (Sprint 7). Every method is best effort: a Redis failure is logged and the call keeps
 * routing, because a wallboard must never break a live call.
 */
@Injectable()
export class WallboardService {
  private readonly logger = new Logger(WallboardService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** A call starts waiting for a ring group. */
  async enter(tenantId: TenantId, callId: string, now = Date.now()): Promise<void> {
    await this.safely('enter', async () => {
      await this.redis.zadd(waitKey(tenantId), now, callId);
      await this.redis.expire(waitKey(tenantId), DAY_TTL_SECONDS);
    });
  }

  /** The call stops waiting and is counted once, with its outcome. */
  async leave(tenantId: TenantId, callId: string, call: QueueCall, now = new Date()): Promise<void> {
    await this.safely('leave', async () => {
      await this.redis.zrem(waitKey(tenantId), callId);
      const outcome = classifyQueueCall(call);
      const key = dayKey(tenantId, now);
      const multi = this.redis.multi().hincrby(key, 'offered', 1).hincrby(key, outcome, 1);
      if (call.waitMs !== null) multi.hincrby(key, 'wait_ms_sum', Math.round(call.waitMs));
      multi.expire(key, DAY_TTL_SECONDS);
      await multi.exec();
    });
  }

  async metrics(tenantId: TenantId, now = new Date()): Promise<WallboardMetrics> {
    const nowMs = now.getTime();
    // One round trip. Each reply is [error, value]; a failed reply is a Redis outage and is surfaced to the caller.
    const replies = await this.redis
      .multi()
      .zremrangebyscore(waitKey(tenantId), 0, nowMs - MAX_WAIT_MS)
      .zrange(waitKey(tenantId), 0, -1, 'WITHSCORES')
      .hgetall(dayKey(tenantId, now))
      .exec();
    if (!replies) throw new Error('wallboard metrics: transaction aborted');
    for (const [err] of replies) if (err) throw err;
    const flat = replies[1]?.[1] as string[];
    const counters = (replies[2]?.[1] ?? {}) as Record<string, string>;
    // WITHSCORES is [member, score, member, score, ...]: the waiting times are the scores.
    const waiting: number[] = [];
    for (let i = 1; i < flat.length; i += 2) waiting.push(Number(flat[i]));
    return summarize({ now: nowMs, waiting, counters });
  }

  private async safely(what: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.logger.warn(`wallboard ${what} skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
