import { Logger } from '@nestjs/common';
import type { TenantId } from '../../database/tenant-id.js';
import { OUTBOX_BATCH_SIZE, retryDelayMs, toClickHouseRow, type ClickHouseCdrRow } from './outbox-row.js';
import type { OutboxStore } from './outbox-store.js';

/** Accepts rows for ClickHouse. Resolves only when they are stored (an insert that returned success). */
export interface CdrSink {
  insert(rows: readonly ClickHouseCdrRow[]): Promise<void>;
}

export interface OutboxRelayOptions {
  readonly store: OutboxStore;
  readonly sink: CdrSink;
  /** Milliseconds. Injected so the backoff can be tested without waiting. */
  readonly clock?: () => number;
  readonly batchSize?: number;
  /** Stops one tenant from holding the sweep: after this many batches the relay moves on and comes back later. */
  readonly maxBatchesPerSweep?: number;
}

export interface RelaySweepResult {
  readonly delivered: number;
  readonly failed: number;
  readonly tenantsSwept: number;
}

const MAX_BATCHES_PER_SWEEP = 20;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Moves outbox rows into ClickHouse (spec 26, task 7.8; decision D22).
 *
 * Guarantees:
 * - Order: rows go out in outbox seq order, per tenant.
 * - Never lost: a row is marked sent only in the same transaction that delivered it, after the sink accepted it.
 *   A crash in between sends it again. That is at-least-once, and ClickHouse makes it effectively once: the
 *   ReplacingMergeTree keeps one row per CDR, and reports read with FINAL.
 * - Never double-counted in a report: see above, plus the one-row-per-CDR rule in the outbox itself.
 * - Failure isolation: a tenant that fails backs off (1 s, 2 s, ... 60 s) while the other tenants keep going.
 *
 * Failure state (backoff) lives in memory. After a restart every tenant is retried at once, which is safe because
 * delivery is idempotent.
 */
export class OutboxRelay {
  private readonly logger = new Logger(OutboxRelay.name);
  private readonly store: OutboxStore;
  private readonly sink: CdrSink;
  private readonly clock: () => number;
  private readonly batchSize: number;
  private readonly maxBatchesPerSweep: number;
  private readonly attempts = new Map<string, number>();
  private readonly retryAt = new Map<string, number>();

  constructor(opts: OutboxRelayOptions) {
    this.store = opts.store;
    this.sink = opts.sink;
    this.clock = opts.clock ?? (() => Date.now());
    this.batchSize = opts.batchSize ?? OUTBOX_BATCH_SIZE;
    this.maxBatchesPerSweep = opts.maxBatchesPerSweep ?? MAX_BATCHES_PER_SWEEP;
  }

  /** One pass over every tenant that is not in backoff. Never throws. */
  async runOnce(): Promise<RelaySweepResult> {
    const now = this.clock();
    let tenants: readonly TenantId[];
    try {
      tenants = await this.store.listTenantIds();
    } catch (err) {
      this.logger.warn(`Outbox tenant list unavailable: ${errorMessage(err)}`);
      return { delivered: 0, failed: 1, tenantsSwept: 0 };
    }

    let delivered = 0;
    let failed = 0;
    let tenantsSwept = 0;
    for (const tenantId of tenants) {
      const wait = this.retryAt.get(tenantId);
      if (wait !== undefined && now < wait) continue;
      tenantsSwept++;
      try {
        delivered += await this.drainTenant(tenantId);
        this.attempts.delete(tenantId);
        this.retryAt.delete(tenantId);
      } catch (err) {
        failed++;
        const attempt = (this.attempts.get(tenantId) ?? 0) + 1;
        const message = errorMessage(err);
        this.attempts.set(tenantId, attempt);
        this.retryAt.set(tenantId, now + retryDelayMs(attempt));
        this.logger.warn(`Outbox delivery failed for tenant ${tenantId} (attempt ${attempt}): ${message}`);
        await this.store.recordFailure(tenantId, this.batchSize, message).catch(() => undefined);
      }
    }
    return { delivered, failed, tenantsSwept };
  }

  /** Drains one tenant in batches until a batch comes back short. Throws on the first failed batch. */
  async drainTenant(tenantId: TenantId): Promise<number> {
    let total = 0;
    for (let i = 0; i < this.maxBatchesPerSweep; i++) {
      const count = await this.store.deliverBatch(tenantId, this.batchSize, async (entries) => {
        await this.sink.insert(entries.map(toClickHouseRow));
      });
      total += count;
      if (count < this.batchSize) break;
    }
    return total;
  }
}
