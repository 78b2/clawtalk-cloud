import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type {
  AutomationRuleRecord,
  AutomationTaskRecord,
  UpdateWebhookHostsRequest,
  WebhookHostsRecord,
} from '@azidtalk/shared-types';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service.js';
import type { TenantId } from '../../database/tenant-id.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { readAllowedHosts } from './allowed-hosts.js';
import { automationRuleSchema, automationRuleUpdateSchema, type AutomationRuleInput } from './automation-rules.js';
import { checkWebhookUrl, MAX_ALLOWED_HOSTS, normalizeAllowedHost, webhookHttpAllowed } from './webhook-url.js';

type Tx = Prisma.TransactionClient;
const PAGE = 200;

const hostsSchema = z.strictObject({ hosts: z.array(z.string().max(253)).max(MAX_ALLOWED_HOSTS) });

const badRequest = () => new BadRequestException({ error: 'bad_request' });
const notFound = () => new NotFoundException({ error: 'not_found' });

/** A malformed id and another tenant's id answer the same 404. */
function checkId(id: string): void {
  if (!z.uuid().safeParse(id).success) throw notFound();
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body);
  if (!res.success) throw badRequest();
  return res.data;
}

type RuleRow = Prisma.AutomationRuleGetPayload<object>;
type TaskRow = Prisma.AutomationTaskGetPayload<object>;

function toRecord(r: RuleRow): AutomationRuleRecord {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    trigger: r.trigger as AutomationRuleRecord['trigger'],
    condition:
      r.conditionType === 'disposition_equals'
        ? { type: 'disposition_equals', disposition: r.conditionDisposition ?? 'FAILED' }
        : { type: 'duration_over', seconds: r.conditionSeconds ?? 0 },
    action: r.actionType === 'send_webhook' ? { type: 'send_webhook', url: r.actionUrl ?? '' } : { type: 'create_task', title: r.actionTitle ?? '' },
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/** Columns for a rule. The CHECK constraints in the migration repeat the closed lists, so a bad row cannot be stored. */
function toRow(input: AutomationRuleInput) {
  return {
    name: input.name,
    enabled: input.enabled,
    trigger: input.trigger,
    conditionType: input.condition.type,
    conditionDisposition: input.condition.type === 'disposition_equals' ? input.condition.disposition : null,
    conditionSeconds: input.condition.type === 'duration_over' ? input.condition.seconds : null,
    actionType: input.action.type,
    actionUrl: input.action.type === 'send_webhook' ? input.action.url : null,
    actionTitle: input.action.type === 'create_task' ? input.action.title : null,
  };
}

const toTask = (r: TaskRow): AutomationTaskRecord => ({
  id: r.id,
  ruleId: r.ruleId,
  callUuid: r.callUuid,
  title: r.title,
  createdAt: r.createdAt.toISOString(),
});

/**
 * Automation administration (Sprint 11). Supervisors read, Admins write. Every query runs in the caller's tenant
 * (`forCurrentTenant`, RLS). A webhook action must pass the same URL check the call flow uses, and its host must be on
 * the tenant's allow-list at the time it is saved; the host is checked again when it is called.
 */
@Injectable()
export class AutomationsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async listRules(): Promise<AutomationRuleRecord[]> {
    const rows = await this.prisma.forCurrentTenant((tx) => tx.automationRule.findMany({ orderBy: { createdAt: 'asc' }, take: PAGE }));
    return rows.map(toRecord);
  }

  async createRule(tenantId: TenantId, body: unknown): Promise<AutomationRuleRecord> {
    const input = parse(automationRuleSchema, body);
    return this.prisma.forCurrentTenant(async (tx) => {
      await this.assertWebhookAllowed(tx, input.action);
      return toRecord(await tx.automationRule.create({ data: { ...toRow(input), tenantId } }));
    });
  }

  async updateRule(id: string, body: unknown): Promise<AutomationRuleRecord> {
    checkId(id);
    const patch = parse(automationRuleUpdateSchema, body);
    return this.prisma.forCurrentTenant(async (tx) => {
      const current = await tx.automationRule.findUnique({ where: { id } });
      if (!current) throw notFound();
      const stored = toRecord(current);
      // The merged rule must pass the same rules as a new one (a disposition on a voicemail is refused here too).
      const merged = automationRuleSchema.safeParse({
        name: patch.name ?? stored.name,
        enabled: patch.enabled ?? stored.enabled,
        trigger: patch.trigger ?? stored.trigger,
        condition: patch.condition ?? stored.condition,
        action: patch.action ?? stored.action,
      });
      if (!merged.success) throw badRequest();
      await this.assertWebhookAllowed(tx, merged.data.action);
      return toRecord(await tx.automationRule.update({ where: { id }, data: toRow(merged.data) }));
    });
  }

  async deleteRule(id: string): Promise<void> {
    checkId(id);
    await this.prisma.forCurrentTenant(async (tx) => {
      if ((await tx.automationRule.deleteMany({ where: { id } })).count === 0) throw notFound();
    });
  }

  async listHosts(): Promise<WebhookHostsRecord> {
    return this.prisma.forCurrentTenant(async (tx) => ({ hosts: await readAllowedHosts(tx) }));
  }

  /** Replaces the whole list in one transaction. Entries are normalised and de-duplicated; any bad entry refuses the lot. */
  async replaceHosts(tenantId: TenantId, body: unknown): Promise<WebhookHostsRecord> {
    const parsed: UpdateWebhookHostsRequest = parse(hostsSchema, body);
    const normalised = parsed.hosts.map((h) => normalizeAllowedHost(h));
    if (normalised.some((h) => h === null)) throw badRequest();
    const hosts = [...new Set(normalised as string[])].sort();
    return this.prisma.forCurrentTenant(async (tx) => {
      await tx.webhookAllowedHost.deleteMany({ where: {} });
      if (hosts.length > 0) await tx.webhookAllowedHost.createMany({ data: hosts.map((host) => ({ tenantId, host })) });
      return { hosts };
    }).catch((err: unknown) => {
      // Two Admins saving at once: the loser sees a conflict, not a stack trace.
      if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002') throw new ConflictException({ error: 'conflict' });
      throw err;
    });
  }

  async listTasks(): Promise<AutomationTaskRecord[]> {
    const rows = await this.prisma.forCurrentTenant((tx) => tx.automationTask.findMany({ orderBy: { createdAt: 'desc' }, take: PAGE }));
    return rows.map(toTask);
  }

  private async assertWebhookAllowed(tx: Tx, action: AutomationRuleInput['action']): Promise<void> {
    if (action.type !== 'send_webhook') return;
    const check = checkWebhookUrl(action.url, { allowHttp: webhookHttpAllowed(), allowedHosts: await readAllowedHosts(tx) });
    if (!check.ok) throw badRequest();
  }
}
