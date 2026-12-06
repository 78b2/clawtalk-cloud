import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { parseTenantId, type TenantId } from '../../database/tenant-id.js';
import { RatingService } from './rating.service.js';
import { RatingScheduler, type RatingSchedulerConfig, type RatingTenantSource } from './rating-scheduler.js';

/** DI token for the scheduler settings, read once from the environment at boot. */
export const RATING_SCHEDULER_CONFIG = Symbol('RATING_SCHEDULER_CONFIG');

/**
 * The tenant ids a pass visits. `azid_app` cannot list `tenants` under RLS, so it calls the SECURITY DEFINER function
 * `outbox_tenant_ids()` (migration 20261204100000), the same cross-tenant read the outbox relay uses. It returns ids only.
 * Every rating write then runs inside that tenant's own `withTenant` transaction.
 */
export class PgRatingTenantSource implements RatingTenantSource {
  constructor(private readonly prisma: PrismaService) {}

  async listTenantIds(): Promise<readonly TenantId[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`SELECT outbox_tenant_ids() AS id`;
    return rows.map((r) => parseTenantId(r.id));
  }
}

/**
 * Runs the rating pass on a timer inside the API process, when `BILLING_RATING_ENABLED=true`. It never blocks a request,
 * and shutdown waits for the pass in flight. The pass itself is idempotent and lock-guarded (see `rating-scheduler.ts`).
 */
@Injectable()
export class RatingSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RatingSchedulerService.name);
  private scheduler: RatingScheduler | null = null;

  constructor(
    @Inject(RATING_SCHEDULER_CONFIG) private readonly config: RatingSchedulerConfig,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RatingService) private readonly rating: RatingService,
  ) {}

  onModuleInit(): void {
    if (!this.config.enabled) {
      this.logger.log('Rating scheduler off (BILLING_RATING_ENABLED is not true).');
      return;
    }
    this.scheduler = new RatingScheduler({
      tenants: new PgRatingTenantSource(this.prisma),
      rating: this.rating,
      intervalMs: this.config.intervalMs,
      onError: (tenantId, err) => {
        const reason = err instanceof Error ? err.name : 'unknown error';
        this.logger.error(
          tenantId === null ? `rating pass could not list tenants (${reason})` : `rating failed for one tenant (${reason})`,
        );
      },
    });
    this.scheduler.start();
    this.logger.log(`Rating scheduler on (every ${this.config.intervalMs} ms).`);
  }

  async onModuleDestroy(): Promise<void> {
    await this.scheduler?.stop();
    this.scheduler = null;
  }
}
