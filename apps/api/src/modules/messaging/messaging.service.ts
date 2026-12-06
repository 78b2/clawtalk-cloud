import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type ConversationRecord,
  type ConversationStatus,
  type InboxMessageEvent,
  type MessageRecord,
  type MessagingChannel,
  type ProviderWebhookResponse,
  UserRole,
} from '@azidtalk/shared-types';
import { z } from 'zod';
import type { Conversation, Message, Prisma } from '../../generated/prisma/client.js';
import { hasMinimumRole } from '../../common/rbac/roles.js';
import { RATE_LIMIT_RULES, RateLimiter } from '../../common/contracts/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import { type TenantId, parseTenantId } from '../../database/tenant-id.js';
import { providerStatusToMessageStatus, statusPredecessors } from './delivery-status.js';
import { MessageDispatcher } from './message-dispatcher.js';
import { MessagingEventsBus } from './messaging-events.js';
import { type ProviderSendRequest } from './messaging.provider.js';
import type { ProviderEnvelope } from './messaging.schemas.js';
import { MessagingPolicyError, type OutboundPlan, type SendInput, canSendFreeText, planOutbound } from './outbound-policy.js';

const CONVERSATION_LIST_LIMIT = 100;
const THREAD_LIMIT = 200;

/** The verified caller: `req.user` from the access token. Never taken from the request body. */
export interface InboxActor {
  readonly sub: string;
  readonly tenantId: TenantId;
  readonly role: UserRole;
}

type Outcome = { readonly status: ProviderWebhookResponse['status']; readonly event?: InboxMessageEvent };

/** Rolls back an inbound transaction whose message was already stored by an earlier delivery. Nothing is written. */
class AlreadyStored extends Error {}

const isSupervisor = (actor: InboxActor): boolean => hasMinimumRole(actor.role, UserRole.SUPERVISOR);

/** Supervisors see everything. Agents see unassigned conversations and their own. */
const canSee = (actor: InboxActor, conv: Pick<Conversation, 'assignedUserId'>): boolean =>
  isSupervisor(actor) || conv.assignedUserId === null || conv.assignedUserId === actor.sub;

const isAssignee = (actor: InboxActor, conv: Pick<Conversation, 'assignedUserId'>): boolean => conv.assignedUserId === actor.sub;

function toConversation(row: Conversation, now: Date): ConversationRecord {
  return {
    id: row.id,
    channel: row.channel,
    contactNumber: row.contactNumber,
    businessNumber: row.businessNumber,
    status: row.status,
    assignedUserId: row.assignedUserId,
    lastInboundAt: row.lastInboundAt ? row.lastInboundAt.toISOString() : null,
    lastMessageAt: row.lastMessageAt.toISOString(),
    canSendFreeText: canSendFreeText(row.channel, row.lastInboundAt, now),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toMessage(row: Message): MessageRecord {
  return {
    id: row.id,
    conversationId: row.conversationId,
    channel: row.channel,
    direction: row.direction,
    status: row.status,
    body: row.body,
    templateId: row.templateId,
    failureCode: row.failureCode,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Maps a policy refusal to its HTTP answer. The body is the fixed code only. */
function planOrThrow(context: Parameters<typeof planOutbound>[0], input: SendInput): OutboundPlan {
  try {
    return planOutbound(context, input);
  } catch (err) {
    if (err instanceof MessagingPolicyError) throw new HttpException({ error: err.code }, err.httpStatus);
    throw err;
  }
}

/**
 * Inbox domain: inbound ingest from provider webhooks (idempotent on the provider event id), delivery receipts, and the
 * agent-facing reads and writes. Every database call runs inside `withTenant` with the tenant from the verified token or
 * from the destination number. No message body is logged.
 */
@Injectable()
export class MessagingService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MessageDispatcher) private readonly dispatcher: MessageDispatcher,
    @Inject(MessagingEventsBus) private readonly events: MessagingEventsBus,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
  ) {}

  // --- Provider webhooks ---------------------------------------------------------------------------------------------

  /**
   * Stores one verified provider event. A repeat of the same (channel, event id) is stored once and answered as
   * `duplicate`. An event for an unknown or disabled number is `ignored`, and nothing is written. Tenant comes from the
   * DID the event names, never from the caller.
   */
  async ingest(channel: MessagingChannel, envelope: ProviderEnvelope, now: Date = new Date()): Promise<ProviderWebhookResponse['status']> {
    const tenantId = await this.resolveDestination(envelope.businessNumber);
    if (tenantId === null) return 'ignored';

    let outcome: Outcome;
    try {
      outcome = await this.prisma.withTenant(tenantId, async (tx) => {
        const ledger = await tx.providerEvent.createMany({
          data: [{ tenantId, channel, eventId: envelope.eventId, kind: envelope.type === 'inbound' ? 'INBOUND' : 'STATUS' }],
          skipDuplicates: true,
        });
        if (ledger.count === 0) return { status: 'duplicate' as const };
        return envelope.type === 'inbound'
          ? this.storeInbound(tx, tenantId, channel, envelope, now)
          : this.applyReceipt(tx, channel, envelope);
      });
    } catch (err) {
      if (err instanceof AlreadyStored) return 'duplicate';
      throw err;
    }
    if (outcome.event) this.events.publish({ tenantId, message: outcome.event });
    return outcome.status;
  }

  /** The tenant that owns an enabled DID (ACTIVE or DELINQUENT tenant), or null. Uses the SECURITY DEFINER lookup. */
  private async resolveDestination(businessNumber: string): Promise<TenantId | null> {
    const rows = await this.prisma.$queryRaw<Array<{ tenant_id: string; enabled: boolean; tenant_status: string }>>`
      SELECT tenant_id::text AS tenant_id, enabled, tenant_status FROM did_lookup_by_number(${businessNumber})`;
    const row = rows[0];
    if (!row || !row.enabled || (row.tenant_status !== 'ACTIVE' && row.tenant_status !== 'DELINQUENT')) return null;
    return parseTenantId(row.tenant_id);
  }

  private async storeInbound(
    tx: Prisma.TransactionClient,
    tenantId: TenantId,
    channel: MessagingChannel,
    envelope: ProviderEnvelope,
    now: Date,
  ): Promise<Outcome> {
    // An inbound reopens a closed conversation and opens the WhatsApp service window.
    const conv = await tx.conversation.upsert({
      where: { tenantId_channel_contactNumber: { tenantId, channel, contactNumber: envelope.contactNumber } },
      create: {
        tenantId,
        channel,
        contactNumber: envelope.contactNumber,
        businessNumber: envelope.businessNumber,
        status: 'OPEN',
        lastInboundAt: now,
        lastMessageAt: now,
      },
      update: { businessNumber: envelope.businessNumber, status: 'OPEN', lastInboundAt: now, lastMessageAt: now },
    });
    const messageId = randomUUID();
    const stored = await tx.message.createMany({
      data: [
        {
          id: messageId,
          tenantId,
          conversationId: conv.id,
          channel,
          direction: 'INBOUND',
          status: 'RECEIVED',
          body: envelope.text ?? '',
          providerMessageId: envelope.providerMessageId,
        },
      ],
      skipDuplicates: true,
    });
    // The same provider message id under a new event id: roll everything back, so the duplicate changes nothing.
    if (stored.count === 0) throw new AlreadyStored();
    return {
      status: 'accepted',
      event: {
        conversationId: conv.id,
        messageId,
        channel,
        direction: 'INBOUND',
        status: 'RECEIVED',
        assignedUserId: conv.assignedUserId,
      },
    };
  }

  /** Moves an outbound message forward on a receipt. A receipt that would move it backwards or sideways is `ignored`. */
  private async applyReceipt(tx: Prisma.TransactionClient, channel: MessagingChannel, envelope: ProviderEnvelope): Promise<Outcome> {
    if (envelope.status === undefined) return { status: 'ignored' };
    const to = providerStatusToMessageStatus(envelope.status);
    const message = await tx.message.findFirst({
      where: { channel, direction: 'OUTBOUND', providerMessageId: envelope.providerMessageId },
      include: { conversation: { select: { assignedUserId: true } } },
    });
    if (!message) return { status: 'ignored' };
    const applied = await tx.message.updateMany({
      where: { id: message.id, status: { in: [...statusPredecessors(to)] } },
      data: { status: to, ...(to === 'FAILED' ? { failureCode: envelope.errorCode ?? 'provider_failed' } : {}) },
    });
    if (applied.count === 0) return { status: 'ignored' };
    return {
      status: 'accepted',
      event: {
        conversationId: message.conversationId,
        messageId: message.id,
        channel,
        direction: 'OUTBOUND',
        status: to,
        assignedUserId: message.conversation.assignedUserId,
      },
    };
  }

  // --- Agent reads and writes ----------------------------------------------------------------------------------------

  async listConversations(actor: InboxActor, filter: { readonly status?: ConversationStatus }): Promise<ConversationRecord[]> {
    const now = new Date();
    return this.prisma.forCurrentTenant(async (tx) => {
      const rows = await tx.conversation.findMany({
        where: {
          ...(filter.status ? { status: filter.status } : {}),
          ...(isSupervisor(actor) ? {} : { OR: [{ assignedUserId: null }, { assignedUserId: actor.sub }] }),
        },
        orderBy: { lastMessageAt: 'desc' },
        take: CONVERSATION_LIST_LIMIT,
      });
      return rows.map((row) => toConversation(row, now));
    });
  }

  async listMessages(actor: InboxActor, conversationId: string): Promise<MessageRecord[]> {
    return this.prisma.forCurrentTenant(async (tx) => {
      const conv = await this.findVisible(tx, actor, conversationId);
      const rows = await tx.message.findMany({
        where: { conversationId: conv.id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: THREAD_LIMIT,
      });
      return rows.reverse().map(toMessage);
    });
  }

  /**
   * Queues an outbound message and returns it as QUEUED. The send happens in the dispatcher, after the commit, and the
   * row becomes SENT or FAILED. Policy (24-hour window, closed template list, body limit) is checked before the insert.
   */
  async sendMessage(actor: InboxActor, conversationId: string, input: SendInput): Promise<MessageRecord> {
    const limit = await this.limiter.consume(RATE_LIMIT_RULES.smsSendPerTenant, actor.tenantId);
    if (!limit.allowed) throw new HttpException({ error: 'rate_limited' }, 429);
    const now = new Date();
    const messageId = randomUUID();
    const prepared = await this.prisma.forCurrentTenant(async (tx) => {
      const conv = await this.findVisible(tx, actor, conversationId);
      if (!isSupervisor(actor) && !isAssignee(actor, conv)) throw new ForbiddenException({ error: 'forbidden' });
      if (conv.status === 'CLOSED') throw new ConflictException({ error: 'conversation_closed' });

      const plan = planOrThrow({ channel: conv.channel, lastInboundAt: conv.lastInboundAt, now }, input);
      const row = await tx.message.create({
        data: {
          id: messageId,
          tenantId: actor.tenantId,
          conversationId: conv.id,
          channel: conv.channel,
          direction: 'OUTBOUND',
          status: 'QUEUED',
          body: plan.body,
          templateId: plan.kind === 'template' ? plan.templateId : null,
          templateParams: plan.kind === 'template' ? [...plan.params] : [],
        },
      });
      await tx.conversation.update({ where: { id: conv.id }, data: { lastMessageAt: now } });

      const request: ProviderSendRequest = {
        channel: conv.channel,
        from: conv.businessNumber,
        to: conv.contactNumber,
        body: plan.body,
        clientRef: messageId,
        ...(plan.kind === 'template' ? { template: { id: plan.templateId, language: plan.language, params: [...plan.params] } } : {}),
      };
      return { row, request, conversationId: conv.id, assignedUserId: conv.assignedUserId };
    });
    this.dispatcher.enqueue({
      tenantId: actor.tenantId,
      messageId,
      conversationId: prepared.conversationId,
      assignedUserId: prepared.assignedUserId,
      request: prepared.request,
    });
    return toMessage(prepared.row);
  }

  /**
   * Assigns (or unassigns) and/or closes a conversation. Agents may claim an unassigned conversation or release their
   * own, and may not hand one to someone else. Supervisors may assign to any active user of their tenant.
   */
  async updateConversation(
    actor: InboxActor,
    conversationId: string,
    patch: { readonly assignedUserId?: string | null; readonly status?: ConversationStatus },
  ): Promise<ConversationRecord> {
    const now = new Date();
    return this.prisma.forCurrentTenant(async (tx) => {
      const conv = await this.findVisible(tx, actor, conversationId);
      if (!isSupervisor(actor)) {
        if (typeof patch.assignedUserId === 'string' && patch.assignedUserId !== actor.sub)
          throw new ForbiddenException({ error: 'forbidden' });
        if (patch.assignedUserId === null && !isAssignee(actor, conv)) throw new ForbiddenException({ error: 'forbidden' });
      }
      if (typeof patch.assignedUserId === 'string' && patch.assignedUserId !== conv.assignedUserId) {
        const user = await tx.user.findFirst({
          where: { id: patch.assignedUserId, tenantId: actor.tenantId, status: 'ACTIVE' },
          select: { id: true },
        });
        if (!user) throw new BadRequestException({ error: 'bad_request' });
      }
      const updated = await tx.conversation.update({
        where: { id: conv.id },
        data: {
          ...(patch.assignedUserId !== undefined ? { assignedUserId: patch.assignedUserId } : {}),
          ...(patch.status !== undefined ? { status: patch.status } : {}),
        },
      });
      return toConversation(updated, now);
    });
  }

  /** The conversation if the caller may see it. Anything else (other tenant, other agent, malformed id) is a 404. */
  private async findVisible(tx: Prisma.TransactionClient, actor: InboxActor, conversationId: string): Promise<Conversation> {
    if (!z.uuid().safeParse(conversationId).success) throw new NotFoundException({ error: 'not_found' });
    const conv = await tx.conversation.findFirst({ where: { id: conversationId, tenantId: actor.tenantId } });
    if (!conv || !canSee(actor, conv)) throw new NotFoundException({ error: 'not_found' });
    return conv;
  }
}
