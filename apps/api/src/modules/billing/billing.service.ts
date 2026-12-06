import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  BillingBalanceResponse,
  BillingUsageResponse,
  CallDirection,
  InvoiceRecord,
  RatingStatus,
  UsageLineRecord,
} from '@azidtalk/shared-types';
import type { TenantId } from '../../database/tenant-id.js';
import { PrismaService } from '../../database/prisma.service.js';
import { addUtcDays, utcStartOfDay } from './billing-dates.js';
import { accountBalances, minorToNumber, paymentJournal, type LedgerAccount, type LedgerSide } from './billing-ledger.js';
import { PAYMENT_ADAPTER, type PaymentAdapter } from './payment-adapter.js';
import { isOutboundBlocked, SpendCapReachedError } from './spend-cap.js';

export type PaymentCollection =
  { readonly status: 'SUCCEEDED'; readonly providerRef: string } | { readonly status: 'DECLINED'; readonly reason: string };

export interface UsageRange {
  /** Inclusive UTC start date, `YYYY-MM-DD`. */
  readonly from: string;
  /** Inclusive UTC end date, `YYYY-MM-DD`. */
  readonly to: string;
  readonly limit?: number;
}

interface Snapshot {
  readonly currency: string | null;
  readonly capMinor: bigint | null;
  readonly owedMinor: bigint;
  readonly paidMinor: bigint;
  readonly revenueMinor: bigint;
}

const DEFAULT_USAGE_LIMIT = 100;
const MAX_LISTED_INVOICES = 100;

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

/**
 * Billing reads, the spend-cap check and the payment path (Sprint 9). Every tenant query runs under `withTenant`, so RLS
 * shows only the caller's rows. Money is returned as safe integer minor units.
 */
@Injectable()
export class BillingService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PAYMENT_ADAPTER) private readonly payments: PaymentAdapter,
  ) {}

  async getBalance(tenantId: TenantId): Promise<BillingBalanceResponse> {
    const s = await this.snapshot(tenantId);
    return {
      currency: s.currency,
      owedMinor: minorToNumber(s.owedMinor),
      paidMinor: minorToNumber(s.paidMinor),
      revenueMinor: minorToNumber(s.revenueMinor),
      spendCapMinor: s.capMinor === null ? null : minorToNumber(s.capMinor),
      outboundAllowed: !isOutboundBlocked(s.capMinor, s.owedMinor),
    };
  }

  /**
   * Spend-cap gate for the telephony code (Sprint 12 contract, signature frozen). Call it before a PSTN OUTBOUND originate:
   * `await billing.assertCanPlaceOutbound(tenantId)`, where `billing` is an injected `BillingService` (`BillingModule`
   * exports it). It resolves when the call may proceed, and throws `SpendCapReachedError` (`code === 'spend_cap_reached'`)
   * when the amount owed has reached the tenant's cap. It only reads: no row is written and no carrier is contacted.
   *
   * Limit: it counts rated usage only. Call records not rated yet are not counted, so the rating scheduler should run
   * often enough for the cap to hold (see `RatingSchedulerService`). Not yet wired into the originate path (vault 31 §7).
   */
  async assertCanPlaceOutbound(tenantId: TenantId): Promise<void> {
    const s = await this.snapshot(tenantId);
    if (isOutboundBlocked(s.capMinor, s.owedMinor)) throw new SpendCapReachedError();
  }

  async getUsage(tenantId: TenantId, range: UsageRange): Promise<BillingUsageResponse> {
    const where = {
      startedAt: { gte: utcStartOfDay(range.from), lt: utcStartOfDay(addUtcDays(range.to, 1)) },
    };
    const limit = range.limit ?? DEFAULT_USAGE_LIMIT;
    return this.prisma.withTenant(tenantId, async (tx) => {
      const plan = await tx.ratePlan.findUnique({ where: { tenantId }, select: { currency: true } });
      const agg = await tx.usageLine.aggregate({ where, _sum: { amountMinor: true }, _count: { _all: true } });
      const rows = await tx.usageLine.findMany({ where, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }], take: limit });
      const lines: UsageLineRecord[] = rows.map((l) => ({
        id: l.id,
        cdrId: l.cdrId,
        direction: l.direction as CallDirection | null,
        ratingStatus: l.ratingStatus as RatingStatus,
        startedAt: l.startedAt.toISOString(),
        billsec: l.billsec,
        billedSec: l.billedSec,
        rateMillicentsPerMin: l.rateMillicentsPerMin,
        amountMinor: minorToNumber(l.amountMinor),
      }));
      return {
        from: range.from,
        to: range.to,
        currency: plan?.currency ?? null,
        totalMinor: minorToNumber(agg._sum.amountMinor ?? 0n),
        count: agg._count._all,
        lines,
      };
    });
  }

  async listInvoices(tenantId: TenantId): Promise<InvoiceRecord[]> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const rows = await tx.invoice.findMany({ orderBy: { seq: 'desc' }, take: MAX_LISTED_INVOICES });
      return rows.map((r) => ({
        id: r.id,
        number: r.number,
        currency: r.currency,
        periodStart: isoDay(r.periodStart),
        periodEnd: isoDay(r.periodEnd),
        totalMinor: minorToNumber(r.totalMinor),
        lineCount: r.lineCount,
        issuedAt: r.issuedAt.toISOString(),
      }));
    });
  }

  /**
   * Collects a payment through the adapter, then books it (DEBIT CASH, CREDIT RECEIVABLE). Nothing is booked unless the
   * adapter reports success. A provider reference is booked once per account, so a replayed success cannot credit twice.
   */
  async collectPayment(
    tenantId: TenantId,
    request: { readonly amountMinor: bigint; readonly idempotencyKey: string },
  ): Promise<PaymentCollection> {
    if (typeof request.amountMinor !== 'bigint' || request.amountMinor <= 0n) {
      throw new RangeError('payment amount must be a positive bigint count of minor units');
    }
    if (request.idempotencyKey.length === 0) throw new RangeError('idempotencyKey is required');

    const currency = await this.prisma.withTenant(tenantId, async (tx) => {
      const plan = await tx.ratePlan.findUnique({ where: { tenantId }, select: { currency: true } });
      if (!plan) throw new RangeError('a tenant needs a rate plan before it can take a payment');
      return plan.currency;
    });

    const outcome = await this.payments.charge({
      tenantId,
      amountMinor: request.amountMinor,
      currency,
      idempotencyKey: request.idempotencyKey,
    });
    if (outcome.status === 'DECLINED') return { status: 'DECLINED', reason: outcome.reason };

    const journalId = randomUUID();
    await this.prisma.withTenant(tenantId, (tx) =>
      tx.ledgerEntry.createMany({
        data: paymentJournal(request.amountMinor).map((e) => ({
          tenantId,
          journalId,
          account: e.account,
          side: e.side,
          amountMinor: e.amountMinor,
          currency,
          source: 'PAYMENT',
          paymentRef: outcome.providerRef,
        })),
      }),
    );
    return { status: 'SUCCEEDED', providerRef: outcome.providerRef };
  }

  private snapshot(tenantId: TenantId): Promise<Snapshot> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const plan = await tx.ratePlan.findUnique({
        where: { tenantId },
        select: { currency: true, spendCapMinor: true },
      });
      const groups = await tx.ledgerEntry.groupBy({ by: ['account', 'side'], _sum: { amountMinor: true } });
      const balances = accountBalances(
        groups.map((g) => ({
          account: g.account as LedgerAccount,
          side: g.side as LedgerSide,
          amountMinor: g._sum.amountMinor ?? 0n,
        })),
      );
      return {
        currency: plan?.currency ?? null,
        capMinor: plan?.spendCapMinor ?? null,
        owedMinor: balances.RECEIVABLE,
        paidMinor: balances.CASH,
        revenueMinor: balances.REVENUE,
      };
    });
  }
}
