/**
 * Sprint 12 audit trail (vault 39_Sprint_12_Audit_And_Observability). Closed lists only: a new action or target type
 * is a contract change that also needs a migration (the `audit_events_action_closed` and `audit_events_entity_type_closed`
 * CHECK constraints) and a note in the vault.
 */

/** Every audited action. The database CHECK constraint must list exactly these values (an int test compares them). */
export const AUDIT_ACTIONS = [
  'CAMPAIGN_DNC_ADDED',
  'CAMPAIGN_DNC_REMOVED',
  'CONTACTS_IMPORTED',
  'DID_IMPORTED',
  'DID_ORDERED',
  'DID_RELEASED',
  'DID_UPDATED',
  'DISPOSITION_RECORDED',
  'DNC_ADDED',
  'DNC_REMOVED',
  'FLOW_RESTORED',
  'FLOW_SAVED',
  'INVOICE_ISSUED',
  'SUPERVISOR_BARGE',
  'SUPERVISOR_LISTEN',
  'SUPERVISOR_WHISPER',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** The kind of row an audit event points at. `targetId` is that row's UUID, never a phone number or a name. */
export const AUDIT_TARGET_TYPES = [
  'call_disposition',
  'call_flow',
  'campaign',
  'campaign_dnc',
  'did_number',
  'dnc_number',
  'invoice',
  'user',
] as const;

export type AuditTargetType = (typeof AUDIT_TARGET_TYPES)[number];

/** One row as the Admin read endpoint returns it. The IP hash is internal and never leaves the API. */
export interface AuditEventRecord {
  id: string;
  action: AuditAction;
  actorUserId: string | null;
  targetType: AuditTargetType;
  targetId: string | null;
  /** Numbers only (for example `{ "added": 1 }`). Never a phone number, a name or free text. */
  counts: Record<string, number>;
  requestId: string | null;
  /** ISO 8601. */
  createdAt: string;
}

/** `GET /audit`: newest first. `nextCursor` is null on the last page; pass it back as `cursor` to continue. */
export interface AuditEventPage {
  items: AuditEventRecord[];
  nextCursor: string | null;
}
