import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import type { TenantId } from '../../database/tenant-id.js';
import { MessagingEventsBus } from './messaging-events.js';
import { MessagingProviders } from './messaging-providers.js';
import { type ProviderSendRequest, ProviderRejectedError, ProviderUnavailableError } from './messaging.provider.js';

export interface DispatchJob {
  readonly tenantId: TenantId;
  readonly messageId: string;
  readonly conversationId: string;
  /** Carried so the outcome event can reach the right agents without another read. */
  readonly assignedUserId: string | null;
  readonly request: ProviderSendRequest;
}

/**
 * Sends queued outbound messages one at a time, in enqueue order. The QUEUED row is the durable record: it stays
 * QUEUED until the provider answers, then becomes SENT (with the provider id) or FAILED (with a code). The queue itself
 * is in-process, so a restart can leave QUEUED rows behind. `QueuedMessageRecovery` re-dispatches them on boot.
 *
 * Logs carry the message id and a failure code, never the body or the provider's free text.
 */
@Injectable()
export class MessageDispatcher {
  private readonly logger = new Logger(MessageDispatcher.name);
  private tail: Promise<void> = Promise.resolve();
  /** Message ids enqueued in this process and not yet recorded. The restart sweep never claims these. */
  private readonly pending = new Set<string>();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MessagingProviders) private readonly providers: MessagingProviders,
    @Inject(MessagingEventsBus) private readonly events: MessagingEventsBus,
  ) {}

  enqueue(job: DispatchJob): void {
    this.pending.add(job.messageId);
    this.tail = this.tail
      .then(() => this.run(job))
      .catch(() => undefined)
      .finally(() => {
        this.pending.delete(job.messageId);
      });
  }

  /** True while this process still has the message queued or in flight. */
  isPending(messageId: string): boolean {
    return this.pending.has(messageId);
  }

  /** Resolves once every job enqueued so far has been sent and recorded. */
  idle(): Promise<void> {
    return this.tail;
  }

  private async run(job: DispatchJob): Promise<void> {
    let result: { readonly providerMessageId: string } | { readonly failureCode: string };
    try {
      const sent = await this.providers.forChannel(job.request.channel).send(job.request);
      result = { providerMessageId: sent.providerMessageId };
    } catch (err) {
      result = { failureCode: failureCodeOf(err) };
    }

    const data =
      'providerMessageId' in result
        ? { status: 'SENT' as const, providerMessageId: result.providerMessageId }
        : { status: 'FAILED' as const, failureCode: result.failureCode };
    let applied: number;
    try {
      const updated = await this.prisma.withTenant(job.tenantId, (tx) =>
        tx.message.updateMany({ where: { id: job.messageId, status: 'QUEUED' }, data }),
      );
      applied = updated.count;
    } catch {
      this.logger.error(`Could not record the send result of message ${job.messageId}`);
      return;
    }
    if ('failureCode' in result) this.logger.warn(`Message ${job.messageId} failed: ${result.failureCode}`);
    if (applied === 1) {
      this.events.publish({
        tenantId: job.tenantId,
        message: {
          conversationId: job.conversationId,
          messageId: job.messageId,
          channel: job.request.channel,
          direction: 'OUTBOUND',
          status: data.status,
          assignedUserId: job.assignedUserId,
        },
      });
    }
  }
}

function failureCodeOf(err: unknown): string {
  if (err instanceof ProviderUnavailableError) return 'provider_unavailable';
  if (err instanceof ProviderRejectedError) return err.code;
  return 'provider_error';
}
