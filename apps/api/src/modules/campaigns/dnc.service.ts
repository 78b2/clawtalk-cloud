import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { DncEntryRecord } from '@azidtalk/shared-types';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service.js';
import type { TenantId } from '../../database/tenant-id.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { VerifiedAccessToken } from '../auth/access-token.verifier.js';
import { writeAudit } from './audit.js';
import { checkDialableInTx, type DialCheck } from './dnc-check.js';
import { addDncSchema } from './campaign-rules.js';
import { normalizePhone } from './phone-normalizer.js';

type Tx = Prisma.TransactionClient;
type DncRow = { id: string; phone: string; campaignId?: string | null; createdAt: Date };

const PAGE = 200;
const notFound = () => new NotFoundException({ error: 'not_found' });
const checkId = (id: string) => {
  if (!z.uuid().safeParse(id).success) throw notFound();
};

const toRecord = (r: DncRow): DncEntryRecord => ({
  id: r.id,
  phone: r.phone,
  campaignId: r.campaignId ?? null,
  createdAt: r.createdAt.toISOString(),
});

/** The E.164 number of a request body, or 400. Nothing else in the body is read. */
function phoneFromBody(body: unknown): string {
  const parsed = addDncSchema.safeParse(body);
  if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
  const e164 = normalizePhone(parsed.data.phone);
  if (e164 === null) throw new BadRequestException({ error: 'invalid_phone' });
  return e164;
}

/**
 * Do-Not-Call lists (task 8.9). Supervisors read, Admins change. Every add and remove is audited without the number.
 * Adding a number also flags the contacts already stored with it, so the queue shows them as suppressed.
 */
@Injectable()
export class DncService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async listTenant(): Promise<DncEntryRecord[]> {
    const rows = await this.prisma.forCurrentTenant((tx) => tx.dncNumber.findMany({ orderBy: { createdAt: 'asc' }, take: PAGE }));
    return rows.map((r) => toRecord({ id: r.id, phone: r.phone, createdAt: r.createdAt }));
  }

  async addTenant(actor: VerifiedAccessToken, body: unknown): Promise<DncEntryRecord> {
    const phone = phoneFromBody(body);
    return this.prisma.forCurrentTenant(async (tx) => {
      if (await tx.dncNumber.findFirst({ where: { phone }, select: { id: true } })) throw new ConflictException({ error: 'already_listed' });
      const row = await tx.dncNumber.create({ data: { tenantId: actor.tenantId, phone, createdByUserId: actor.sub } });
      const flagged = await tx.campaignContact.updateMany({ where: { phone }, data: { status: 'SUPPRESSED_DNC' } });
      await writeAudit(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        action: 'DNC_ADDED',
        entityType: 'dnc_number',
        entityId: row.id,
        counts: { added: 1, contactsFlagged: flagged.count },
      });
      return toRecord({ id: row.id, phone: row.phone, createdAt: row.createdAt });
    });
  }

  async removeTenant(actor: VerifiedAccessToken, id: string): Promise<void> {
    checkId(id);
    await this.prisma.forCurrentTenant(async (tx) => {
      if ((await tx.dncNumber.deleteMany({ where: { id } })).count === 0) throw notFound();
      await writeAudit(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        action: 'DNC_REMOVED',
        entityType: 'dnc_number',
        entityId: id,
        counts: { removed: 1 },
      });
    });
  }

  async listCampaign(campaignId: string): Promise<DncEntryRecord[]> {
    checkId(campaignId);
    return this.prisma.forCurrentTenant(async (tx) => {
      await this.assertCampaign(tx, campaignId);
      const rows = await tx.campaignDnc.findMany({ where: { campaignId }, orderBy: { createdAt: 'asc' }, take: PAGE });
      return rows.map((r) => toRecord({ id: r.id, phone: r.phone, campaignId: r.campaignId, createdAt: r.createdAt }));
    });
  }

  async addCampaign(actor: VerifiedAccessToken, campaignId: string, body: unknown): Promise<DncEntryRecord> {
    checkId(campaignId);
    const phone = phoneFromBody(body);
    return this.prisma.forCurrentTenant(async (tx) => {
      await this.assertCampaign(tx, campaignId);
      if (await tx.campaignDnc.findFirst({ where: { campaignId, phone }, select: { id: true } })) {
        throw new ConflictException({ error: 'already_listed' });
      }
      const row = await tx.campaignDnc.create({ data: { tenantId: actor.tenantId, campaignId, phone, createdByUserId: actor.sub } });
      const flagged = await tx.campaignContact.updateMany({ where: { campaignId, phone }, data: { status: 'SUPPRESSED_DNC' } });
      await writeAudit(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        action: 'CAMPAIGN_DNC_ADDED',
        entityType: 'campaign_dnc',
        entityId: row.id,
        counts: { added: 1, contactsFlagged: flagged.count },
      });
      return toRecord({ id: row.id, phone: row.phone, campaignId, createdAt: row.createdAt });
    });
  }

  async removeCampaign(actor: VerifiedAccessToken, campaignId: string, entryId: string): Promise<void> {
    checkId(campaignId);
    checkId(entryId);
    await this.prisma.forCurrentTenant(async (tx) => {
      await this.assertCampaign(tx, campaignId);
      if ((await tx.campaignDnc.deleteMany({ where: { id: entryId, campaignId } })).count === 0) throw notFound();
      await writeAudit(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        action: 'CAMPAIGN_DNC_REMOVED',
        entityType: 'campaign_dnc',
        entityId: entryId,
        counts: { removed: 1 },
      });
    });
  }

  /**
   * The check the dialer calls before every originate (task 8.9). The dialer works outside an HTTP request, so it
   * passes the tenant id it already holds; the check runs in its own `withTenant` transaction. Code that already holds
   * a tenant transaction calls `checkDialableInTx` instead.
   */
  checkDialableFor(tenantId: TenantId, campaignId: string, rawPhone: string): Promise<DialCheck> {
    return this.prisma.withTenant(tenantId, (tx) => checkDialableInTx(tx, campaignId, rawPhone));
  }

  private async assertCampaign(tx: Tx, campaignId: string): Promise<void> {
    if (!(await tx.campaign.findUnique({ where: { id: campaignId }, select: { id: true } }))) throw notFound();
  }
}
