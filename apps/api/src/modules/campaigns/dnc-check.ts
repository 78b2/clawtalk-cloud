import type { Prisma } from '../../generated/prisma/client.js';
import { normalizePhone } from './phone-normalizer.js';

export type DialBlock = 'TENANT_DNC' | 'CAMPAIGN_DNC' | 'INVALID_NUMBER';

export type DialCheck = { readonly dialable: true } | { readonly dialable: false; readonly block: DialBlock };

/**
 * The dial check of Sprint 8 task 8.9. The dialer (Sprint 8 tasks 8.3 to 8.5) calls it before every originate, inside the
 * tenant transaction it already holds, so the decision and the lookup see the same data.
 * Tenant-wide DNC blocks every campaign. Per-campaign DNC blocks only its campaign. A number that cannot be normalized
 * is never dialed. The check is a pure lookup: it writes nothing.
 */
export async function checkDialableInTx(tx: Prisma.TransactionClient, campaignId: string, rawPhone: string): Promise<DialCheck> {
  const phone = normalizePhone(rawPhone);
  if (phone === null) return { dialable: false, block: 'INVALID_NUMBER' };
  if (await tx.dncNumber.findFirst({ where: { phone }, select: { id: true } })) return { dialable: false, block: 'TENANT_DNC' };
  if (await tx.campaignDnc.findFirst({ where: { campaignId, phone }, select: { id: true } })) return { dialable: false, block: 'CAMPAIGN_DNC' };
  return { dialable: true };
}
