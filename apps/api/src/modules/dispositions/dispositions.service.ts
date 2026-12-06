import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { CampaignAnalytics, DispositionRecord } from '@azidtalk/shared-types';
import { z } from 'zod';
import { TenantContext } from '../../common/tenant-context/tenant-context.js';
import { PrismaService } from '../../database/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { CALLBACK_SCHEDULER, CAMPAIGN_DNC_PORT, type CallbackScheduler, type CampaignDncPort } from './disposition.ports.js';
import {
  buildCampaignAnalytics,
  validateCallbackTime,
  type AgentDispositionRow,
  type CallbackRejection,
  type CampaignTotals,
} from './disposition.rules.js';
import { recordDispositionSchema } from './disposition.schema.js';

interface DispositionRow {
  id: string;
  callUuid: string;
  campaignId: string;
  contactId: string;
  agentUserId: string | null;
  disposition: DispositionRecord['disposition'];
  callbackAt: Date | null;
  createdAt: Date;
}

const uuid = z.uuid();

/** The HTTP error code per callback rejection. The global filter forwards only `error`, so each reason is its own code. */
const CALLBACK_ERROR: Record<CallbackRejection, string> = {
  format: 'callback_format',
  nonexistent_local_time: 'callback_nonexistent_time',
  past: 'callback_in_past',
  too_far: 'callback_too_far',
};

/** The SQLSTATE of a failed raw query, read through Prisma's driver-adapter error shape. */
function sqlStateOf(err: unknown): string | undefined {
  const e = err as { meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } } | null;
  const code = e?.meta?.driverAdapterError?.cause?.originalCode;
  return typeof code === 'string' ? code : undefined;
}

function toRecord(row: DispositionRow): DispositionRecord {
  return {
    id: row.id,
    callUuid: row.callUuid,
    campaignId: row.campaignId,
    contactId: row.contactId,
    agentUserId: row.agentUserId,
    disposition: row.disposition,
    callbackAt: row.callbackAt === null ? null : row.callbackAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Sprint 8 (8.6-8.8). Every database access runs through `forCurrentTenant()`, so RLS scopes it to the tenant bound by
 * the verified token. A disposition, its DNC entry and its callback schedule are written in one transaction: any
 * failure rolls all of them back and the agent is told to retry.
 */
@Injectable()
export class DispositionsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TenantContext) private readonly tenantContext: TenantContext,
    @Inject(CALLBACK_SCHEDULER) private readonly callbacks: CallbackScheduler,
    @Inject(CAMPAIGN_DNC_PORT) private readonly dnc: CampaignDncPort,
  ) {}

  /** Task 8.6 + 8.7: stores the disposition of one call. A second disposition for the same call is refused (409). */
  async record(agentUserId: string, input: unknown): Promise<DispositionRecord> {
    const parsed = recordDispositionSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
    const body = parsed.data;
    const tenantId = this.tenantContext.require();

    return this.prisma.forCurrentTenant(async (tx) => {
      const [tenant] = await tx.$queryRaw<{ timezone: string }[]>`SELECT timezone FROM tenants WHERE id = ${tenantId}::uuid`;
      if (!tenant) throw new NotFoundException({ error: 'not_found' });

      let callbackAtMs: number | null = null;
      if (body.disposition === 'CALLBACK') {
        const check = validateCallbackTime(body.callbackAt!, tenant.timezone, Date.now());
        if (!check.ok) throw new BadRequestException({ error: CALLBACK_ERROR[check.reason] });
        callbackAtMs = check.atMs;
      }

      let inserted: DispositionRow[];
      try {
        inserted = await tx.$queryRaw<DispositionRow[]>`
          INSERT INTO call_dispositions (tenant_id, call_uuid, campaign_id, contact_id, agent_user_id, disposition, callback_at)
          VALUES (${tenantId}::uuid, ${body.callUuid}::uuid, ${body.campaignId}::uuid, ${body.contactId}::uuid,
                  ${agentUserId}::uuid, ${body.disposition}::"DispositionCode",
                  ${callbackAtMs === null ? null : new Date(callbackAtMs)}::timestamptz)
          ON CONFLICT (tenant_id, call_uuid) DO NOTHING
          RETURNING id, call_uuid AS "callUuid", campaign_id AS "campaignId", contact_id AS "contactId",
                    agent_user_id AS "agentUserId", disposition::text AS disposition, callback_at AS "callbackAt",
                    created_at AS "createdAt"`;
      } catch (err) {
        // (tenant_id, campaign_id) names no campaign of this tenant: unknown, or another tenant's (the FK ignores RLS).
        if (sqlStateOf(err) === '23503') throw new NotFoundException({ error: 'not_found' });
        throw err;
      }
      const row = inserted[0];
      if (!row) throw new ConflictException({ error: 'already_dispositioned' });
      await AuditService.record(tx, { tenantId, actorUserId: agentUserId, action: 'DISPOSITION_RECORDED', targetType: 'call_disposition', targetId: row.id });

      if (body.disposition === 'DNC') {
        try {
          await this.dnc.addToDnc(tx, { tenantId, campaignId: body.campaignId, contactId: body.contactId });
        } catch {
          throw new ServiceUnavailableException({ error: 'unavailable' });
        }
      }
      if (callbackAtMs !== null) {
        try {
          await this.callbacks.schedule({ tenantId, campaignId: body.campaignId, contactId: body.contactId, atMs: callbackAtMs });
        } catch {
          throw new ServiceUnavailableException({ error: 'unavailable' });
        }
      }
      return toRecord(row);
    });
  }

  /** Task 8.8: campaign numbers from PostgreSQL, Supervisors and above. An unknown or foreign campaign reads as zeros. */
  async campaignAnalytics(campaignId: string): Promise<CampaignAnalytics> {
    if (!uuid.safeParse(campaignId).success) throw new NotFoundException({ error: 'not_found' });
    const tenantId = this.tenantContext.require();
    return this.prisma.forCurrentTenant(async (tx) => {
      const [totals] = await tx.$queryRaw<CampaignTotals[]>`
        SELECT count(*)::int AS "calls",
               (count(*) FILTER (WHERE disposition <> 'NO_ANSWER'))::int AS "connectedCalls",
               (count(DISTINCT contact_id))::int AS "contactsAttempted",
               (count(DISTINCT contact_id) FILTER (WHERE disposition <> 'NO_ANSWER'))::int AS "contactsReached"
          FROM call_dispositions
         WHERE tenant_id = ${tenantId}::uuid AND campaign_id = ${campaignId}::uuid`;
      const agentRows = await tx.$queryRaw<AgentDispositionRow[]>`
        SELECT d.agent_user_id::text AS "agentUserId",
               NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), '') AS "agentName",
               d.disposition::text AS disposition,
               count(*)::int AS n
          FROM call_dispositions d
          LEFT JOIN users u ON u.tenant_id = d.tenant_id AND u.id = d.agent_user_id
         WHERE d.tenant_id = ${tenantId}::uuid AND d.campaign_id = ${campaignId}::uuid
         GROUP BY d.agent_user_id, u.first_name, u.last_name, d.disposition`;
      return buildCampaignAnalytics({
        campaignId,
        totals: totals ?? { calls: 0, connectedCalls: 0, contactsAttempted: 0, contactsReached: 0 },
        agentRows,
      });
    });
  }
}
