import { ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { isPlanId, limitReached, type PlanId } from './plan-limits.js';

export interface SubscriptionView {
  readonly planId: PlanId | null;
  readonly status: 'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'CANCELED' | null;
  readonly maxSeats: number | null;
  readonly maxNumbers: number | null;
  readonly seatsUsed: number;
  readonly numbersUsed: number;
  readonly trialEndsAt: string | null;
  readonly currentPeriodEnd: string | null;
}

/**
 * Plan enforcement for one workspace (sprint 13). Every read here is scoped by FORCE RLS to the transaction's tenant, so
 * the counts and the subscription row always belong to the caller's workspace. The guards must run inside that tenant
 * transaction, in the same transaction as the write they protect.
 */
@Injectable()
export class SubscriptionService {
  private readonly logger = new Logger(SubscriptionService.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** Read-only view for the billing page. */
  viewForCurrentTenant(): Promise<SubscriptionView> {
    return this.prisma.forCurrentTenant(async (tx) => {
      const sub = await tx.subscription.findFirst();
      const seatsUsed = await tx.user.count({ where: { status: { in: ['ACTIVE', 'INVITED'] } } });
      const numbersUsed = await tx.didNumber.count();
      if (!sub) {
        return { planId: null, status: null, maxSeats: null, maxNumbers: null, seatsUsed, numbersUsed, trialEndsAt: null, currentPeriodEnd: null };
      }
      return {
        planId: isPlanId(sub.planId) ? sub.planId : null,
        status: sub.status,
        maxSeats: sub.maxSeats,
        maxNumbers: sub.maxNumbers,
        seatsUsed,
        numbersUsed,
        trialEndsAt: sub.trialEndsAt?.toISOString() ?? null,
        currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
      };
    });
  }

  /** Throws 403 `seat_limit_reached` when one more seat would go over the plan. */
  async assertSeatAvailable(tx: Prisma.TransactionClient): Promise<void> {
    const sub = await tx.subscription.findFirst({ select: { maxSeats: true } });
    if (!sub || sub.maxSeats === null) return;
    const used = await tx.user.count({ where: { status: { in: ['ACTIVE', 'INVITED'] } } });
    if (limitReached(used, sub.maxSeats)) throw new ForbiddenException({ error: 'seat_limit_reached' });
  }

  /** Throws 403 `number_limit_reached` when one more number would go over the plan. */
  async assertNumberAvailable(tx: Prisma.TransactionClient): Promise<void> {
    const sub = await tx.subscription.findFirst({ select: { maxNumbers: true } });
    if (!sub || sub.maxNumbers === null) return;
    const used = await tx.didNumber.count();
    if (limitReached(used, sub.maxNumbers)) throw new ForbiddenException({ error: 'number_limit_reached' });
  }

  /**
   * Suspends every workspace whose trial ended while unpaid. One transaction per tenant, so one failure does not stop the
   * others. Returns how many were suspended.
   */
  async suspendExpiredTrials(now: Date = new Date()): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ tenant_id: string }>>`
      SELECT subscriptions_past_trial_ids(${now}::timestamptz) AS tenant_id`;
    let suspended = 0;
    for (const row of rows) {
      const tenantId = row.tenant_id;
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT suspend_unpaid_tenant(${tenantId}::uuid)`;
        });
        suspended += 1;
        this.logger.log(`trial ended unpaid: workspace suspended (tenant=${tenantId})`);
      } catch (err) {
        const reason = err instanceof Error ? err.name : 'unknown error';
        this.logger.error(`could not suspend expired trial (tenant=${tenantId}, ${reason})`);
      }
    }
    return suspended;
  }
}
