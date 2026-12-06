import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { InvoiceRecord } from '@azidtalk/shared-types';
import type { TenantId } from '../../database/tenant-id.js';
import { PrismaService } from '../../database/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { addUtcDays, isIsoDate, utcStartOfDay } from './billing-dates.js';
import { minorToNumber } from './billing-ledger.js';

export interface InvoicePeriod {
  /** Inclusive UTC start date, `YYYY-MM-DD`. */
  readonly from: string;
  /** Inclusive UTC end date, `YYYY-MM-DD`. */
  readonly to: string;
}

/** `INV-000001`, numbered per tenant. */
export function formatInvoiceNumber(seq: number): string {
  return `INV-${String(seq).padStart(6, '0')}`;
}

/**
 * Issues invoices for a period from usage lines (Sprint 9 task 9.5). Each billable usage line (amount > 0) is invoiced at
 * most once; a second run for the same period issues nothing new. Invoices are issued at creation and never change
 * (database trigger). Numbers are per tenant: a transaction-scoped advisory lock serializes issuing within a tenant.
 */
@Injectable()
export class InvoiceService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** Returns the invoice, or `null` when the tenant has no plan or no uninvoiced billable usage in the period. */
  async issueInvoice(tenantId: TenantId, period: InvoicePeriod): Promise<InvoiceRecord | null> {
    if (!isIsoDate(period.from) || !isIsoDate(period.to) || period.to < period.from) {
      throw new RangeError('invoice period must be two ISO dates, from <= to');
    }
    const startsAt = utcStartOfDay(period.from);
    const endsBefore = utcStartOfDay(addUtcDays(period.to, 1));

    return this.prisma.withTenant(tenantId, async (tx) => {
      const plan = await tx.ratePlan.findUnique({ where: { tenantId }, select: { currency: true } });
      if (!plan) return null;

      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId}::text, 0))`;

      const lines = await tx.usageLine.findMany({
        where: {
          amountMinor: { gt: 0n },
          startedAt: { gte: startsAt, lt: endsBefore },
          invoiceLines: { none: {} },
        },
        orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
      });
      if (lines.length === 0) return null;

      const totalMinor = lines.reduce((sum, l) => sum + l.amountMinor, 0n);
      const last = await tx.invoice.aggregate({ _max: { seq: true } });
      const seq = (last._max.seq ?? 0) + 1;
      const invoiceId = randomUUID();
      const invoice = await tx.invoice.create({
        data: {
          id: invoiceId,
          tenantId,
          seq,
          number: formatInvoiceNumber(seq),
          currency: plan.currency,
          periodStart: startsAt,
          periodEnd: utcStartOfDay(period.to),
          totalMinor,
          lineCount: lines.length,
        },
      });
      await tx.invoiceLine.createMany({
        data: lines.map((l) => ({
          tenantId,
          invoiceId,
          usageLineId: l.id,
          direction: l.direction,
          billedSec: l.billedSec,
          startedAt: l.startedAt,
          amountMinor: l.amountMinor,
        })),
      });

      await AuditService.record(tx, { tenantId, actorUserId: null, action: 'INVOICE_ISSUED', targetType: 'invoice', targetId: invoiceId });
      const record: InvoiceRecord = {
        id: invoice.id,
        number: invoice.number,
        currency: invoice.currency,
        periodStart: period.from,
        periodEnd: period.to,
        totalMinor: minorToNumber(totalMinor),
        lineCount: lines.length,
        issuedAt: invoice.issuedAt.toISOString(),
      };
      return record;
    });
  }
}
