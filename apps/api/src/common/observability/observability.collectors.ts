import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { parseTenantId } from '../../database/tenant-id.js';
import { PrismaService } from '../../database/prisma.service.js';
import { DIALER_CAMPAIGNS_KEY } from '../../modules/dialer/dialer-queue.js';
import { REDIS_CLIENT } from '../../redis/redis.constants.js';

/** The database is read at most this often, however many times Prometheus scrapes. */
const CACHE_MS = 15_000;
/** Bounds one scrape: a huge campaign list is sampled, never walked to the end. */
const MAX_CAMPAIGNS = 5_000;

/**
 * Age, in seconds, of the oldest unsent CDR outbox row across all tenants (spec 26). Read per tenant inside `withTenant`,
 * so RLS applies: the cross-tenant list comes from the existing SECURITY DEFINER function `outbox_tenant_ids()`, and no
 * role is widened for a metric. 0 when nothing is waiting.
 */
@Injectable()
export class OutboxLagCollector {
  private cached: { at: number; value: number } | null = null;

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async lagSeconds(now: number = Date.now()): Promise<number> {
    if (this.cached !== null && now - this.cached.at < CACHE_MS) return this.cached.value;
    const tenants = await this.prisma.$queryRaw<Array<{ id: string }>>`SELECT outbox_tenant_ids() AS id`;
    let oldestMs: number | null = null;
    for (const { id } of tenants) {
      const [row] = await this.prisma.withTenant(parseTenantId(id), (tx) =>
        tx.$queryRaw<Array<{ oldest: Date | null }>>`SELECT min(created_at) AS oldest FROM cdr_outbox WHERE sent_at IS NULL`,
      );
      if (row?.oldest) oldestMs = Math.min(oldestMs ?? Number.POSITIVE_INFINITY, row.oldest.getTime());
    }
    const value = oldestMs === null ? 0 : Math.max(0, (now - oldestMs) / 1000);
    this.cached = { at: now, value };
    return value;
  }
}

/**
 * Contacts waiting in the power dialer queues (spec 29). Each running campaign is one member of `dialer:campaigns`, and
 * its queue is a sorted set at `dialer:<tenant>:<campaign>`. Redis holds no personal data here: only counts are read.
 */
@Injectable()
export class DialerDepthCollector {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async depth(): Promise<number> {
    const members = (await this.redis.smembers(DIALER_CAMPAIGNS_KEY)).slice(0, MAX_CAMPAIGNS);
    if (members.length === 0) return 0;
    const multi = this.redis.multi();
    for (const member of members) multi.zcard(`dialer:${member}`);
    const replies = await multi.exec();
    if (!replies) throw new Error('dialer depth transaction aborted');
    return replies.reduce((sum, [err, res]) => (err ? sum : sum + Number(res)), 0);
  }
}
