import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, type AuditAction, type AuditTargetType } from '@azidtalk/shared-types';
import { currentRequestContext } from '../../common/observability/request-context.js';
import type { Prisma } from '../../generated/prisma/client.js';

export interface AuditEventInput {
  /** The tenant of the change. From the verified token or the transaction's tenant, never from client input alone. */
  readonly tenantId: string;
  /** The user who made the change, or null for a system action (a scheduled invoice run). */
  readonly actorUserId: string | null;
  readonly action: AuditAction;
  readonly targetType: AuditTargetType;
  /** The changed row's UUID. Never a phone number, a name or an e-mail address. */
  readonly targetId: string | null;
  /** Numbers only, under plain identifier keys. */
  readonly counts?: Readonly<Record<string, number>>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Plain identifiers, camelCase allowed (`contactsFlagged`). Digits, spaces and punctuation are refused: they could carry a number. */
const COUNT_KEY_RE = /^[a-zA-Z][a-zA-Z_]{0,31}$/;

function assertUuid(value: string, what: string): void {
  if (!UUID_RE.test(value)) throw new TypeError(`audit ${what} must be a UUID`);
}

function validate(event: AuditEventInput): void {
  if (!(AUDIT_ACTIONS as readonly string[]).includes(event.action)) throw new TypeError(`unknown audit action: ${String(event.action)}`);
  if (!(AUDIT_TARGET_TYPES as readonly string[]).includes(event.targetType)) {
    throw new TypeError(`unknown audit target type: ${String(event.targetType)}`);
  }
  assertUuid(event.tenantId, 'tenant id');
  if (event.actorUserId !== null) assertUuid(event.actorUserId, 'actor id');
  if (event.targetId !== null) assertUuid(event.targetId, 'target id');
  for (const [key, value] of Object.entries(event.counts ?? {})) {
    if (!COUNT_KEY_RE.test(key)) throw new TypeError('audit count keys must be plain identifiers');
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('audit counts must be non-negative integers');
  }
}

/**
 * The audit trail (spec 39, Sprint 12). `record` writes one `audit_events` row inside the caller's transaction, so the
 * change and its audit row commit or roll back together. The row also carries the request id and the keyed IP hash of
 * the current HTTP request, when there is one.
 *
 * Static and stateless on purpose: a module can call it without changing its constructor (no DI wiring to edit).
 * The input is checked against the closed lists before any write, so a refused event never reaches the database.
 */
export class AuditService {
  static async record(tx: Prisma.TransactionClient, event: AuditEventInput): Promise<void> {
    validate(event);
    const ctx = currentRequestContext();
    await tx.auditEvent.create({
      data: {
        tenantId: event.tenantId,
        actorUserId: event.actorUserId,
        action: event.action,
        entityType: event.targetType,
        entityId: event.targetId,
        counts: { ...(event.counts ?? {}) },
        requestId: ctx?.requestId ?? null,
        ipHash: ctx?.ipHash ?? null,
      },
    });
  }
}
