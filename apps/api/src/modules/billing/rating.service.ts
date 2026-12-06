import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { CallDirection } from '@azidtalk/shared-types';
import type { TenantId } from '../../database/tenant-id.js';
import { PrismaService } from '../../database/prisma.service.js';
import { usageJournal } from './billing-ledger.js';
import { rateCdr, utcDate, type RateRowInput, type RatingCdr } from './billing-rating.js';

export interface RatingRunResult {
  /** Usage lines created by this run. A CDR already rated (or rated concurrently) is not counted again. */
  readonly created: number;
  /** True when the tenant has no rate plan yet: its CDRs stay unrated until one exists. */
  readonly noPlan: boolean;
}

interface PendingCdr {
  readonly id: string;
  readonly leg: 'A' | 'B';
  readonly sipUser: string | null;
  readonly callerNumber: string | null;
  readonly destinationNumber: string | null;
  readonly billsec: number;
  readonly startedAt: Date;
}

const DEFAULT_BATCH = 100;
const MAX_BATCH = 1000;
/** Namespace of the per-tenant rating lock. Distinct from the invoice lock, which hashes the bare tenant id. */
const RATING_LOCK_NAMESPACE = 'azidtalk.billing.rating:';

interface BatchOutcome {
  readonly created: number;
  readonly scanned: number;
  readonly noPlan: boolean;
  /** Another run holds this tenant's rating lock. This run stops; the holder finishes the tenant. */
  readonly busy: boolean;
}

/**
 * Rates every CDR exactly once (Sprint 9 task 9.2). A CDR without a usage line is pending; the insert of its usage line
 * uses `ON CONFLICT (cdr_id) DO NOTHING`, and the journal is written only when that insert actually happened. So a
 * replayed or concurrent run never books a CDR twice. Each batch is its own transaction, under `withTenant`.
 *
 * Sprint 12: each batch first takes a transaction-scoped advisory lock for the tenant (`pg_try_advisory_xact_lock`, never
 * waits). Two replicas therefore never rate the same tenant at once; the one that does not get the lock returns early.
 */
@Injectable()
export class RatingService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async rateNewCdrs(tenantId: TenantId, batchSize = DEFAULT_BATCH): Promise<RatingRunResult> {
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH) {
      throw new RangeError(`batchSize must be an integer between 1 and ${MAX_BATCH}`);
    }
    let created = 0;
    for (;;) {
      const batch = await this.rateBatch(tenantId, batchSize);
      if (batch.busy) return { created, noPlan: false };
      if (batch.noPlan) return { created, noPlan: true };
      created += batch.created;
      if (batch.scanned < batchSize) return { created, noPlan: false };
    }
  }

  private rateBatch(tenantId: TenantId, batchSize: number): Promise<BatchOutcome> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${RATING_LOCK_NAMESPACE}::text || ${tenantId}::text, 0)) AS locked`;
      if (lock?.locked !== true) return { created: 0, scanned: 0, noPlan: false, busy: true };

      const plan = await tx.ratePlan.findUnique({
        where: { tenantId },
        select: { id: true, currency: true, incrementSec: true },
      });
      if (!plan) return { created: 0, scanned: 0, noPlan: true, busy: false };

      const rows = await tx.rateRow.findMany({
        select: { direction: true, prefix: true, rateMillicentsPerMin: true, effectiveFrom: true },
      });
      const rateRows: RateRowInput[] = rows.map((r) => ({
        direction: r.direction as CallDirection,
        prefix: r.prefix,
        rateMillicentsPerMin: r.rateMillicentsPerMin,
        effectiveFrom: utcDate(r.effectiveFrom),
      }));

      // cdrs has no usage line yet. The NOT EXISTS is served by usage_lines_cdr_id_key.
      const pending = await tx.$queryRaw<PendingCdr[]>`
        SELECT c.id, c.leg::text AS leg, c.sip_user AS "sipUser", c.caller_number AS "callerNumber",
               c.destination_number AS "destinationNumber", c.billsec, c.started_at AS "startedAt"
          FROM cdrs c
         WHERE NOT EXISTS (SELECT 1 FROM usage_lines u WHERE u.cdr_id = c.id)
         ORDER BY c.started_at, c.id
         LIMIT ${batchSize}`;

      let created = 0;
      for (const cdr of pending) {
        const input: RatingCdr = {
          leg: cdr.leg,
          sipUser: cdr.sipUser,
          callerNumber: cdr.callerNumber,
          destinationNumber: cdr.destinationNumber,
          billsec: cdr.billsec,
          startedAt: cdr.startedAt,
        };
        const decision = rateCdr(input, { incrementSec: plan.incrementSec }, rateRows);
        const lineId = randomUUID();
        const inserted = await tx.usageLine.createMany({
          data: [
            {
              id: lineId,
              tenantId,
              cdrId: cdr.id,
              direction: decision.direction,
              ratingStatus: decision.ratingStatus,
              currency: plan.currency,
              incrementSec: plan.incrementSec,
              billsec: cdr.billsec,
              billedSec: decision.billedSec,
              rateMillicentsPerMin: decision.rateMillicentsPerMin,
              ratedNumber: decision.ratedNumber,
              amountMinor: decision.amountMinor,
              startedAt: cdr.startedAt,
            },
          ],
          skipDuplicates: true,
        });
        if (inserted.count === 0) continue; // already rated (replay or a concurrent run): nothing to book twice
        created++;
        if (decision.amountMinor > 0n) {
          await tx.ledgerEntry.createMany({
            data: usageJournal(decision.amountMinor).map((e) => ({
              tenantId,
              journalId: lineId,
              account: e.account,
              side: e.side,
              amountMinor: e.amountMinor,
              currency: plan.currency,
              source: 'USAGE',
              usageLineId: lineId,
            })),
          });
        }
      }
      return { created, scanned: pending.length, noPlan: false, busy: false };
    });
  }
}
