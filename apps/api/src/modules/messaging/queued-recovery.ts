import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { type MessagingChannel, WHATSAPP_TEMPLATES } from '@azidtalk/shared-types';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { type TenantId, parseTenantId } from '../../database/tenant-id.js';
import { type DispatchJob, MessageDispatcher } from './message-dispatcher.js';
import type { ProviderSendRequest } from './messaging.provider.js';

/**
 * A QUEUED row untouched for this long is treated as left behind by a restart. A live send ends within the provider
 * timeout (10 s), so a row this old is not in flight in a healthy process.
 */
export const QUEUED_RECOVERY_AFTER_MS = 2 * 60_000;
/** The second boot pass runs this long after the first, so a row queued just before a crash is caught then. */
const SECOND_PASS_DELAY_MS = QUEUED_RECOVERY_AFTER_MS + 5_000;
const BATCH_PER_TENANT = 100;

export interface RecoveryResult {
  /** Tenants visited (every tenant id the lookup returns; suspended tenants are visited and skipped). */
  readonly tenants: number;
  /** Rows claimed and handed to the dispatcher in this pass. */
  readonly claimed: number;
}

/**
 * Re-dispatches outbound rows left QUEUED by a restart. Idempotent: a row is claimed by moving its `updated_at` to now,
 * conditional on it still being QUEUED and stale, so a second pass skips it. A row this process is still sending is
 * skipped. The dispatcher's final update is conditional on QUEUED too. Delivery is at least once: a crash after the
 * provider accepted a message but before the row was updated can send it twice (Vonage has no idempotency key).
 *
 * The tenant list comes from `outbox_tenant_ids()`, a SECURITY DEFINER function granted to the app role. Every row read
 * and claim then runs inside `withTenant`, so RLS still applies. Logs carry counts and ids only, never bodies.
 */
@Injectable()
export class QueuedMessageRecovery {
  private readonly logger = new Logger(QueuedMessageRecovery.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MessageDispatcher) private readonly dispatcher: MessageDispatcher,
  ) {}

  async sweep(now: Date = new Date()): Promise<RecoveryResult> {
    const cutoff = new Date(now.getTime() - QUEUED_RECOVERY_AFTER_MS);
    const tenantRows = await this.prisma.$queryRaw<Array<{ id: string }>>`SELECT ids.id::text AS id FROM outbox_tenant_ids() AS ids(id)`;
    let claimed = 0;
    for (const { id } of tenantRows) {
      const tenantId = parseTenantId(id);
      try {
        const jobs = await this.prisma.withTenant(tenantId, (tx) => this.claimStale(tx, tenantId, cutoff, now));
        // Enqueue only after the claim commits, so the dispatcher never races an uncommitted claim.
        for (const job of jobs) this.dispatcher.enqueue(job);
        claimed += jobs.length;
      } catch {
        this.logger.error(`Restart sweep failed for one tenant (tenant ${id})`);
      }
    }
    if (claimed > 0) this.logger.log(`Restart sweep re-queued ${claimed} message(s)`);
    return { tenants: tenantRows.length, claimed };
  }

  private async claimStale(tx: Prisma.TransactionClient, tenantId: TenantId, cutoff: Date, now: Date): Promise<DispatchJob[]> {
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { status: true } });
    if (!tenant || (tenant.status !== 'ACTIVE' && tenant.status !== 'DELINQUENT')) return [];

    const rows = await tx.message.findMany({
      where: { direction: 'OUTBOUND', status: 'QUEUED', updatedAt: { lt: cutoff } },
      include: { conversation: { select: { businessNumber: true, contactNumber: true, assignedUserId: true } } },
      orderBy: { createdAt: 'asc' },
      take: BATCH_PER_TENANT,
    });

    const jobs: DispatchJob[] = [];
    for (const row of rows) {
      if (this.dispatcher.isPending(row.id)) continue;
      const claim = await tx.message.updateMany({
        where: { id: row.id, status: 'QUEUED', updatedAt: { lt: cutoff } },
        data: { updatedAt: now },
      });
      if (claim.count !== 1) continue;
      jobs.push({
        tenantId,
        messageId: row.id,
        conversationId: row.conversationId,
        assignedUserId: row.conversation.assignedUserId,
        request: requestFor(row.id, row.channel, row.body, row.templateId, row.templateParams, row.conversation),
      });
    }
    return jobs;
  }
}

/** Rebuilds the provider request from the stored row. The template language comes from the closed list. */
function requestFor(
  messageId: string,
  channel: MessagingChannel,
  body: string,
  templateId: string | null,
  templateParams: readonly string[],
  conversation: { readonly businessNumber: string; readonly contactNumber: string },
): ProviderSendRequest {
  const base = {
    channel,
    from: conversation.businessNumber,
    to: conversation.contactNumber,
    body,
    clientRef: messageId,
  };
  if (templateId === null) return base;
  const definition = WHATSAPP_TEMPLATES.find((t) => t.id === templateId);
  return { ...base, template: { id: templateId, language: definition?.language ?? 'en_US', params: [...templateParams] } };
}

/**
 * Runs the sweep at boot, without holding up startup, and once more after `SECOND_PASS_DELAY_MS`. The second pass covers
 * rows that were still inside the bound at the first pass. The timer is cleared on shutdown. A failed pass is logged,
 * never thrown, so a database outage at boot cannot stop the API from starting.
 */
@Injectable()
export class QueuedRecoveryBoot implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(QueuedRecoveryBoot.name);
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(@Inject(QueuedMessageRecovery) private readonly recovery: QueuedMessageRecovery) {}

  /** Starts the first pass without waiting for it, so a slow database never delays startup. */
  onApplicationBootstrap(): Promise<void> {
    void this.pass();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pass();
    }, SECOND_PASS_DELAY_MS);
    this.timer.unref?.();
    return Promise.resolve();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private async pass(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.recovery.sweep(new Date());
    } catch {
      this.logger.error('Restart sweep failed');
    }
  }
}
