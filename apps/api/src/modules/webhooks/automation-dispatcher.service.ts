import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { TenantId } from '../../database/tenant-id.js';
import { type Subscription } from 'rxjs';
import { CallEventSource, RoutingEventsBus, type VoicemailCreatedEvent } from '../../common/contracts/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import { readAllowedHosts } from './allowed-hosts.js';
import { ruleMatches, factsFromHangup, factsFromVoicemail, type AutomationEventFacts, type RuleView } from './automation-rules.js';
import type { WebhookRequest, WebhookResult } from './webhook-egress.js';
import { webhookHttpAllowed } from './webhook-url.js';

/** Injection token for the outbound sender. Production: the SSRF-safe client. Tests replace only its network seams. */
export const WEBHOOK_SENDER = 'WEBHOOK_SENDER';
export type WebhookSender = (req: WebhookRequest) => Promise<WebhookResult>;

/** An automation webhook may take a little longer than a call flow node, but never more than the flow limit. */
const ACTION_WEBHOOK_TIMEOUT_MS = 3000;
const MAX_RULES_PER_EVENT = 200;

interface RuleRow {
  id: string;
  trigger: string;
  conditionType: string;
  conditionDisposition: string | null;
  conditionSeconds: number | null;
  actionType: string;
  actionUrl: string | null;
  actionTitle: string | null;
}

/** Maps a stored row to the rule shape the matcher uses. The DB CHECK constraints make the casts below safe. */
function toView(row: RuleRow): RuleView & { id: string; action: { type: 'send_webhook'; url: string } | { type: 'create_task'; title: string } } {
  const condition =
    row.conditionType === 'disposition_equals'
      ? ({ type: 'disposition_equals', disposition: row.conditionDisposition } as const)
      : ({ type: 'duration_over', seconds: row.conditionSeconds ?? 0 } as const);
  const action =
    row.actionType === 'send_webhook'
      ? ({ type: 'send_webhook', url: row.actionUrl ?? '' } as const)
      : ({ type: 'create_task', title: row.actionTitle ?? '' } as const);
  return { id: row.id, trigger: row.trigger as RuleView['trigger'], condition: condition as RuleView['condition'], action };
}

/**
 * Runs the tenant's enabled rules against each call that ends and each voicemail that arrives (Sprint 11, 11.1-11.3).
 *
 * Idempotent: `automation_runs` has a unique key per (rule, event), so a replayed event claims nothing new. A
 * create_task run and its task are written in one transaction. A webhook run is claimed BEFORE the request is sent, so a
 * crash mid-request means "not retried" (at most once) rather than a duplicate POST to a CRM.
 *
 * Subscribers never block the event stream: each event is handled in its own promise, and failures are logged, not thrown.
 */
@Injectable()
export class AutomationDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutomationDispatcher.name);
  private readonly inFlight = new Set<Promise<void>>();
  private subscriptions: Subscription[] = [];

  constructor(
    @Inject(CallEventSource) private readonly callEvents: CallEventSource,
    @Inject(RoutingEventsBus) private readonly routingEvents: RoutingEventsBus,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(WEBHOOK_SENDER) private readonly send: WebhookSender,
  ) {}

  onModuleInit(): void {
    this.subscriptions.push(
      this.callEvents.events$.subscribe((ev) => {
        if (ev.type !== 'call.hungup') return;
        const facts = factsFromHangup(ev);
        if (facts) this.track(ev.tenantId, facts);
      }),
      this.routingEvents.voicemails$.subscribe((ev: VoicemailCreatedEvent) => this.track(ev.tenantId, factsFromVoicemail(ev))),
    );
  }

  async onModuleDestroy(): Promise<void> {
    for (const s of this.subscriptions) s.unsubscribe();
    this.subscriptions = [];
    if (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  /** Entry point for any other trigger source (campaign dispositions, once the dialer publishes them). */
  dispatch(tenantId: TenantId, facts: AutomationEventFacts): void {
    this.track(tenantId, facts);
  }

  private track(tenantId: TenantId, facts: AutomationEventFacts): void {
    const task: Promise<void> = this.run(tenantId, facts)
      .catch((err: unknown) => {
        this.logger.error(`Automation failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => this.inFlight.delete(task));
    this.inFlight.add(task);
  }

  private async run(tenantId: TenantId, facts: AutomationEventFacts): Promise<void> {
    const rows = await this.prisma.withTenant(tenantId, (tx) =>
      tx.automationRule.findMany({
        where: { enabled: true, trigger: facts.trigger },
        orderBy: { createdAt: 'asc' },
        take: MAX_RULES_PER_EVENT,
      }),
    );
    for (const row of rows) {
      const rule = toView(row);
      if (!ruleMatches(rule, facts)) continue;
      if (rule.action.type === 'create_task') {
        await this.createTask(tenantId, rule.id, facts, rule.action.title);
      } else {
        await this.sendWebhook(tenantId, rule.id, facts, rule.action.url);
      }
    }
  }

  private async createTask(tenantId: TenantId, ruleId: string, facts: AutomationEventFacts, title: string): Promise<void> {
    await this.prisma.withTenant(tenantId, async (tx) => {
      const claimed = await tx.automationRun.createMany({
        data: [{ tenantId, ruleId, eventKey: facts.eventKey, outcome: 'SUCCESS' }],
        skipDuplicates: true,
      });
      // A replayed event: this rule already ran for this call. Nothing else is written.
      if (claimed.count === 0) return;
      await tx.automationTask.create({ data: { tenantId, ruleId, callUuid: facts.callUuid, title } });
    });
  }

  private async sendWebhook(tenantId: TenantId, ruleId: string, facts: AutomationEventFacts, url: string): Promise<void> {
    const claimed = await this.prisma.withTenant(tenantId, (tx) =>
      tx.automationRun.createMany({ data: [{ tenantId, ruleId, eventKey: facts.eventKey, outcome: 'CLAIMED' }], skipDuplicates: true }),
    );
    if (claimed.count === 0) return;

    const { slug, allowedHosts } = await this.prisma.withTenant(tenantId, async (tx) => ({
      slug: (await tx.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } }))?.slug ?? null,
      allowedHosts: await readAllowedHosts(tx),
    }));
    if (slug === null) {
      await this.finish(tenantId, ruleId, facts, { outcome: 'error', status: null, reason: 'dns' });
      return;
    }

    // The event as JSON: the fixed fields only. The caller number is never sent from an automation.
    const body = JSON.stringify({
      event: facts.trigger,
      tenantSlug: slug,
      callUuid: facts.callUuid,
      occurredAt: facts.occurredAt,
      durationSec: facts.durationSec,
      disposition: facts.disposition,
      voicemailId: facts.voicemailId,
    });
    const result = await this.send({ url, body, timeoutMs: ACTION_WEBHOOK_TIMEOUT_MS, allowedHosts, allowHttp: webhookHttpAllowed() });
    await this.finish(tenantId, ruleId, facts, result);
  }

  private async finish(tenantId: TenantId, ruleId: string, facts: AutomationEventFacts, result: WebhookResult): Promise<void> {
    const outcome = result.outcome === 'success' ? 'SUCCESS' : result.outcome === 'timeout' ? 'TIMEOUT' : 'ERROR';
    await this.prisma.withTenant(tenantId, (tx) =>
      tx.automationRun.updateMany({
        where: { ruleId, eventKey: facts.eventKey },
        data: { outcome, reason: result.reason, finishedAt: new Date() },
      }),
    );
  }
}
