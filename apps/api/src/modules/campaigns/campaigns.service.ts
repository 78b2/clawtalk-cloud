import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  CampaignStatus,
  type CampaignRecord,
  type ContactImportMapping,
  type ContactImportResult,
  type ContactImportRowError,
} from '@azidtalk/shared-types';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { VerifiedAccessToken } from '../auth/access-token.verifier.js';
import { writeAudit } from './audit.js';
import {
  acceptsUploads,
  canTransition,
  createCampaignSchema,
  isConfigEditable,
  isDeletable,
  mappingSchema,
  updateCampaignSchema,
} from './campaign-rules.js';
import { ImportRejectError, planContactImport, type ImportCandidate } from './contact-import.js';

type Tx = Prisma.TransactionClient;
type CampaignRow = Prisma.CampaignGetPayload<{ include: typeof countInclude }>;

const PAGE = 200;
/** Rows in one database transaction of an upload. Each batch commits on its own; a repeated upload is idempotent. */
const BATCH = 1000;
const MAX_ERRORS = 1000;
const CONFIG_FIELDS = ['name', 'callerNumber', 'voicemailAudio', 'pauseSeconds', 'ringGroupId'] as const;

const countInclude = { _count: { select: { contacts: true } } } satisfies Prisma.CampaignInclude;

const notFound = () => new NotFoundException({ error: 'not_found' });
const badRequest = (error = 'bad_request') => new BadRequestException({ error });
const conflict = (error: string) => new ConflictException({ error });

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body);
  if (!res.success) throw badRequest();
  return res.data;
}

/** A malformed id and another tenant's id answer the same 404. */
function checkId(id: string): void {
  if (!z.uuid().safeParse(id).success) throw notFound();
}

/**
 * Campaigns (task 8.1), contact-list upload (task 8.2) and the Do-Not-Call check at upload time (task 8.9).
 * Supervisors read, Admins write. Every query runs in the caller's tenant (`forCurrentTenant`, RLS), and every
 * reference (caller DID, ring group) is looked up through RLS, so a foreign id is indistinguishable from a missing one.
 */
@Injectable()
export class CampaignsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async list(): Promise<CampaignRecord[]> {
    return this.prisma.forCurrentTenant(async (tx) => {
      const rows = await tx.campaign.findMany({ orderBy: { createdAt: 'asc' }, take: PAGE, include: countInclude });
      return this.toRecords(tx, rows);
    });
  }

  async get(id: string): Promise<CampaignRecord> {
    checkId(id);
    return this.prisma.forCurrentTenant(async (tx) => {
      const row = await tx.campaign.findUnique({ where: { id }, include: countInclude });
      if (!row) throw notFound();
      return (await this.toRecords(tx, [row]))[0]!;
    });
  }

  async create(actor: VerifiedAccessToken, body: unknown): Promise<CampaignRecord> {
    const input = parse(createCampaignSchema, body);
    return this.prisma.forCurrentTenant(async (tx) => {
      const callerDidId = await this.callerDidId(tx, input.callerNumber);
      await this.assertRingGroup(tx, input.ringGroupId);
      const row = await tx.campaign.create({
        data: {
          tenantId: actor.tenantId,
          name: input.name,
          status: CampaignStatus.DRAFT,
          callerDidId,
          ringGroupId: input.ringGroupId,
          voicemailAudio: input.voicemailAudio,
          pauseSeconds: input.pauseSeconds,
        },
        include: countInclude,
      });
      return (await this.toRecords(tx, [row]))[0]!;
    });
  }

  async update(id: string, body: unknown): Promise<CampaignRecord> {
    checkId(id);
    const patch = parse(updateCampaignSchema, body);
    return this.prisma.forCurrentTenant(async (tx) => {
      const current = await tx.campaign.findUnique({ where: { id }, select: { status: true } });
      if (!current) throw notFound();
      const touchesConfig = CONFIG_FIELDS.some((f) => patch[f] !== undefined);
      if (touchesConfig && !isConfigEditable(current.status)) throw conflict('campaign_locked');
      if (patch.status !== undefined && !canTransition(current.status, patch.status)) throw conflict('invalid_transition');

      const data: Prisma.CampaignUncheckedUpdateInput = {};
      if (patch.name !== undefined) data.name = patch.name;
      if (patch.callerNumber !== undefined) data.callerDidId = await this.callerDidId(tx, patch.callerNumber);
      if (patch.voicemailAudio !== undefined) data.voicemailAudio = patch.voicemailAudio;
      if (patch.pauseSeconds !== undefined) data.pauseSeconds = patch.pauseSeconds;
      if (patch.ringGroupId !== undefined) {
        await this.assertRingGroup(tx, patch.ringGroupId);
        data.ringGroupId = patch.ringGroupId;
      }
      if (patch.status !== undefined) data.status = patch.status;

      const row = await tx.campaign.update({ where: { id }, data, include: countInclude });
      // Checked after the write, inside the same transaction: a refusal rolls the whole update back.
      if (row.status === CampaignStatus.RUNNING && !(await this.isReadyToRun(tx, row.callerDidId, row.ringGroupId))) {
        throw conflict('campaign_not_ready');
      }
      return (await this.toRecords(tx, [row]))[0]!;
    });
  }

  async remove(id: string): Promise<void> {
    checkId(id);
    await this.prisma.forCurrentTenant(async (tx) => {
      const current = await tx.campaign.findUnique({ where: { id }, select: { status: true } });
      if (!current) throw notFound();
      if (!isDeletable(current.status)) throw conflict('campaign_locked');
      await tx.campaign.delete({ where: { id } });
    });
  }

  /**
   * Contact-list upload (task 8.2). The file is planned in memory first (per-row shape, in-list duplicates), then
   * committed in batches of 1 000 rows: each batch checks both DNC lists and inserts the rest, skipping numbers the
   * campaign already holds. A repeated upload therefore adds nothing new. The audit row carries counts only.
   */
  async importContacts(actor: VerifiedAccessToken, campaignId: string, csvText: string, mappingRaw: string | undefined): Promise<ContactImportResult> {
    checkId(campaignId);
    let mapping: ContactImportMapping;
    try {
      mapping = parse(mappingSchema, JSON.parse(mappingRaw ?? 'null'));
    } catch {
      throw badRequest();
    }

    const campaign = await this.prisma.forCurrentTenant((tx) => tx.campaign.findUnique({ where: { id: campaignId }, select: { status: true } }));
    if (!campaign) throw notFound();
    if (!acceptsUploads(campaign.status)) throw conflict('campaign_locked');

    let plan: ReturnType<typeof planContactImport>;
    try {
      plan = planContactImport(csvText, mapping);
    } catch (err) {
      if (err instanceof ImportRejectError) throw badRequest(err.code);
      throw err;
    }

    let accepted = 0;
    let alreadyInCampaign = 0;
    const dncRows: number[] = [];
    for (let start = 0; start < plan.candidates.length; start += BATCH) {
      const batch = plan.candidates.slice(start, start + BATCH);
      const outcome = await this.prisma.forCurrentTenant((tx) => this.insertBatch(tx, actor, campaignId, batch));
      accepted += outcome.inserted;
      alreadyInCampaign += outcome.allowed - outcome.inserted;
      dncRows.push(...outcome.blockedRows);
    }

    const rowErrors: ContactImportRowError[] = [
      ...plan.rejects.map((r) => ({ row: r.row, reason: r.reason })),
      ...dncRows.map((row) => ({ row, reason: 'dnc_listed' as const })),
    ].sort((a, b) => a.row - b.row);
    const result: ContactImportResult = {
      total: plan.totalRows,
      accepted,
      rejected: rowErrors.length,
      dncSuppressed: dncRows.length,
      duplicatesInList: plan.rejects.filter((r) => r.reason === 'duplicate_in_list').length,
      alreadyInCampaign,
      errors: rowErrors.slice(0, MAX_ERRORS),
      errorsTruncated: rowErrors.length > MAX_ERRORS,
    };

    await this.prisma.forCurrentTenant((tx) =>
      writeAudit(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        action: 'CONTACTS_IMPORTED',
        entityType: 'campaign',
        entityId: campaignId,
        counts: {
          total: result.total,
          accepted: result.accepted,
          rejected: result.rejected,
          dncSuppressed: result.dncSuppressed,
          duplicatesInList: result.duplicatesInList,
          alreadyInCampaign: result.alreadyInCampaign,
        },
      }),
    );
    return result;
  }

  private async insertBatch(
    tx: Tx,
    actor: VerifiedAccessToken,
    campaignId: string,
    batch: readonly ImportCandidate[],
  ): Promise<{ allowed: number; inserted: number; blockedRows: number[] }> {
    const phones = batch.map((c) => c.phone);
    const tenantHits = await tx.dncNumber.findMany({ where: { phone: { in: phones } }, select: { phone: true } });
    const campaignHits = await tx.campaignDnc.findMany({ where: { campaignId, phone: { in: phones } }, select: { phone: true } });
    const blocked = new Set([...tenantHits, ...campaignHits].map((r) => r.phone));
    const allowedRows = batch.filter((c) => !blocked.has(c.phone));
    const blockedRows = batch.filter((c) => blocked.has(c.phone)).map((c) => c.row);
    let inserted = 0;
    if (allowedRows.length > 0) {
      const res = await tx.campaignContact.createMany({
        data: allowedRows.map((c) => ({
          tenantId: actor.tenantId,
          campaignId,
          phone: c.phone,
          firstName: c.firstName,
          lastName: c.lastName,
          customFields: { ...c.customFields },
        })),
        skipDuplicates: true,
      });
      inserted = res.count;
    }
    return { allowed: allowedRows.length, inserted, blockedRows };
  }

  /** The caller ID must be an enabled DID of this tenant. RLS hides other tenants' numbers, so they read as unknown. */
  private async callerDidId(tx: Tx, callerNumber: string): Promise<string> {
    const did = await tx.didNumber.findFirst({ where: { number: callerNumber, enabled: true }, select: { id: true } });
    if (!did) throw badRequest('invalid_caller_id');
    return did.id;
  }

  private async assertRingGroup(tx: Tx, ringGroupId: string): Promise<void> {
    if (!(await tx.ringGroup.findFirst({ where: { id: ringGroupId }, select: { id: true } }))) throw badRequest('invalid_ring_group');
  }

  /** A campaign can start only with a ring target and an enabled caller ID. Deleting either leaves it NULL or disabled. */
  private async isReadyToRun(tx: Tx, callerDidId: string | null, ringGroupId: string | null): Promise<boolean> {
    if (callerDidId === null || ringGroupId === null) return false;
    const did = await tx.didNumber.findFirst({ where: { id: callerDidId, enabled: true }, select: { id: true } });
    return did !== null;
  }

  /** One query for the caller DID numbers and ring group names of a page of campaigns. */
  private async toRecords(tx: Tx, rows: readonly CampaignRow[]): Promise<CampaignRecord[]> {
    const didIds = [...new Set(rows.map((r) => r.callerDidId).filter((v): v is string => v !== null))];
    const groupIds = [...new Set(rows.map((r) => r.ringGroupId).filter((v): v is string => v !== null))];
    const dids = didIds.length > 0 ? await tx.didNumber.findMany({ where: { id: { in: didIds } }, select: { id: true, number: true } }) : [];
    const groups = groupIds.length > 0 ? await tx.ringGroup.findMany({ where: { id: { in: groupIds } }, select: { id: true, name: true } }) : [];
    const numberOf = new Map(dids.map((d) => [d.id, d.number]));
    const nameOf = new Map(groups.map((g) => [g.id, g.name]));
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      callerNumber: r.callerDidId === null ? null : (numberOf.get(r.callerDidId) ?? null),
      voicemailAudio: r.voicemailAudio,
      pauseSeconds: r.pauseSeconds,
      ringGroupId: r.ringGroupId,
      ringGroupName: r.ringGroupId === null ? null : (nameOf.get(r.ringGroupId) ?? null),
      contactCount: r._count.contacts,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));
  }
}
