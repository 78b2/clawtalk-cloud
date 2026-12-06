import type { AuditAction, AuditTargetType } from '@azidtalk/shared-types';
import type { Prisma } from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';

/** The audited actions of the campaigns module (tasks 8.2 and 8.9). Each one is in the shared closed list. */
export type CampaignAuditAction = Extract<
  AuditAction,
  'CONTACTS_IMPORTED' | 'DNC_ADDED' | 'DNC_REMOVED' | 'CAMPAIGN_DNC_ADDED' | 'CAMPAIGN_DNC_REMOVED'
>;

export interface AuditEntry {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly action: CampaignAuditAction;
  readonly entityType: Extract<AuditTargetType, 'campaign' | 'dnc_number' | 'campaign_dnc'>;
  readonly entityId: string | null;
  /** Numbers only. Phone numbers, names and any free text never go in here. */
  readonly counts: Readonly<Record<string, number>>;
}

/**
 * Writes one audit row inside the caller's transaction, so a change and its audit row commit or roll back together.
 * Delegates to the shared `AuditService` (spec 39), which also stamps the request id and the keyed IP hash.
 */
export async function writeAudit(tx: Prisma.TransactionClient, entry: AuditEntry): Promise<void> {
  await AuditService.record(tx, {
    tenantId: entry.tenantId,
    actorUserId: entry.actorUserId,
    action: entry.action,
    targetType: entry.entityType,
    targetId: entry.entityId,
    counts: entry.counts,
  });
}
