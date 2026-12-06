import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import type { TenantId } from '../../database/tenant-id.js';
import { checkDialableInTx } from '../campaigns/dnc-check.js';
import { DialerCampaignDirectory, DncChecker, OwnedDidDirectory, type DialerCampaign, type DialerContact } from './dialer-ports.js';

/** Custom fields are text values only (campaigns contract); anything else in the JSON is ignored. */
function textFields(raw: unknown): Record<string, string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') out[k] = v;
  return out;
}

/** Caller-ID ownership for PSTN originates: under `withTenant` (RLS) and the explicit tenant filter. */
@Injectable()
export class PrismaOwnedDidDirectory extends OwnedDidDirectory {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {
    super();
  }

  async resolveOwnedDid(tenantId: TenantId, didId: string): Promise<string | null> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const row = await tx.didNumber.findFirst({
        where: { id: didId, tenantId, enabled: true },
        select: { number: true },
      });
      return row?.number ?? null;
    });
  }
}

/** Campaign and contact reads for the dialer, each in its own `withTenant` transaction (the dialer has no request). */
@Injectable()
export class PrismaDialerCampaignDirectory extends DialerCampaignDirectory {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {
    super();
  }

  async findCampaign(tenantId: TenantId, campaignId: string): Promise<DialerCampaign | null> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const row = await tx.campaign.findUnique({
        where: { id: campaignId },
        select: {
          id: true,
          name: true,
          status: true,
          ringGroupId: true,
          pauseSeconds: true,
          voicemailAudio: true,
          callerDidId: true,
        },
      });
      return row;
    });
  }

  async findContact(tenantId: TenantId, contactId: string): Promise<DialerContact | null> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const row = await tx.campaignContact.findUnique({
        where: { id: contactId },
        select: { id: true, phone: true, firstName: true, lastName: true, customFields: true },
      });
      if (!row) return null;
      const fullName = [row.firstName, row.lastName].filter((p): p is string => Boolean(p)).join(' ');
      return { id: row.id, fullName, phoneNumber: row.phone, customFields: textFields(row.customFields) };
    });
  }
}

/**
 * The campaigns module's dial check (`checkDialableInTx`: tenant-wide DNC, per-campaign DNC, an unnormalizable number),
 * run inside the dialer's own tenant transaction so the decision and the lookup see the same data.
 */
@Injectable()
export class PrismaDncChecker extends DncChecker {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {
    super();
  }

  async isSuppressed(tenantId: TenantId, campaignId: string, phoneNumber: string): Promise<boolean> {
    const check = await this.prisma.withTenant(tenantId, (tx) => checkDialableInTx(tx, campaignId, phoneNumber));
    return !check.dialable;
  }
}
