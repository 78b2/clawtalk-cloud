import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { filter, type Subscription } from 'rxjs';
import { CallEventSource, type CallHungUp } from '../../common/contracts/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import { buildCdrOutboxPayload } from '../outbox/outbox-row.js';
import { mapDisposition } from '../telephony/esl/esl-mapper.js';

/** 3 bounded retries after the first attempt (spec 21 §11.2). */
const RETRY_DELAYS_MS = [150, 300, 600] as const;

/** Reads the Postgres SQLSTATE through Prisma's error shapes (P-codes and the driver adapter cause). */
function errorKind(err: unknown): 'duplicate' | 'permanent' | 'transient' {
  if (typeof err !== 'object' || err === null) return 'transient';
  const e = err as { code?: unknown; meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } };
  const sqlState = e.meta?.driverAdapterError?.cause?.originalCode;
  if (e.code === 'P2002' || e.code === '23505' || sqlState === '23505') return 'duplicate';
  // FK (tenant gone), CHECK, or RLS WITH CHECK violations do not get better by retrying.
  if (e.code === 'P2003' || sqlState === '23503' || sqlState === '23514' || sqlState === '42501') return 'permanent';
  return 'transient';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Stateless per-leg CDR writer (spec 21 D22). Consumes `call.hungup` and inserts one immutable `cdrs` row per leg
 * inside `withTenant(event.tenantId)`. Idempotent: a duplicate `leg_uuid` (replayed event) counts as `deduplicated`.
 * Transient DB errors get 3 bounded retries, then the CDR is dropped and counted; the subscription never dies.
 */
@Injectable()
export class CdrWriter implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CdrWriter.name);
  private readonly inFlight = new Set<Promise<void>>();
  private subscription: Subscription | null = null;
  private stopping = false;

  readonly stats = {
    written: 0,
    deduplicated: 0,
    droppedDbError: 0,
  };

  constructor(
    @Inject(CallEventSource) private readonly callEvents: CallEventSource,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    this.stopping = false;
    this.subscription = this.callEvents.events$
      .pipe(filter((ev): ev is CallHungUp => ev.type === 'call.hungup'))
      .subscribe((ev) => {
        const task: Promise<void> = this.persistWithRetry(ev)
          .catch((err: unknown) => {
            this.logger.error(`Unexpected CDR writer error: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => this.inFlight.delete(task));
        this.inFlight.add(task);
      });
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    this.subscription?.unsubscribe();
    this.subscription = null;
    if (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  private async persistWithRetry(ev: CallHungUp): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.writeOnce(ev);
        this.stats.written++;
        return;
      } catch (err) {
        const kind = errorKind(err);
        if (kind === 'duplicate') {
          this.stats.deduplicated++;
          return;
        }
        if (kind === 'permanent' || attempt >= RETRY_DELAYS_MS.length || this.stopping) {
          this.stats.droppedDbError++;
          this.logger.warn(
            `Dropped CDR leg=${ev.legId} after ${attempt + 1} attempt(s): ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
        await delay(RETRY_DELAYS_MS[attempt]!);
      }
    }
  }

  private async writeOnce(ev: CallHungUp): Promise<void> {
    await this.prisma.withTenant(ev.tenantId, async (tx) => {
      // RLS scopes this lookup to the event's tenant; the mapper already proved sipUser's prefix == the slug.
      const userId =
        ev.sipUser === null
          ? null
          : ((await tx.sipExtension.findUnique({ where: { sipUser: ev.sipUser }, select: { userId: true } }))?.userId ??
            null);

      const cdr = await tx.cdr.create({
        data: {
          tenantId: ev.tenantId,
          callId: ev.callId,
          legUuid: ev.legId,
          leg: ev.leg,
          fsNode: ev.node.slice(0, 64),
          sipUser: ev.sipUser,
          userId,
          callerNumber: ev.caller,
          destinationNumber: ev.destination,
          startedAt: ev.startedAt,
          answeredAt: ev.answeredAt,
          endedAt: ev.endedAt,
          billsec: ev.billsec,
          hangupCause: ev.cause,
          disposition: mapDisposition(ev.answeredAt, ev.cause),
        },
      });
      // Sprint 7 task 7.8 (D22): the analytics copy is written in this same transaction, never dual-written. If this
      // insert fails, the CDR rolls back with it and the event is retried like any other transient error.
      await tx.cdrOutbox.create({
        data: { tenantId: ev.tenantId, cdrId: cdr.id, payload: buildCdrOutboxPayload(cdr) },
      });
    });
  }
}
