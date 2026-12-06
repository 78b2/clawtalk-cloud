import { Inject, Injectable } from '@nestjs/common';
import type { AuditEventPage, AuditEventRecord, AuditAction, AuditTargetType } from '@azidtalk/shared-types';
import { PrismaService } from '../../database/prisma.service.js';
import { encodeAuditCursor, type ListAuditQuery } from './audit.cursor.js';

interface AuditRow {
  id: string;
  action: string;
  actorUserId: string | null;
  targetType: string;
  targetId: string | null;
  counts: unknown;
  requestId: string | null;
  createdAt: Date;
}

function toRecord(row: AuditRow): AuditEventRecord {
  return {
    id: row.id,
    action: row.action as AuditAction,
    actorUserId: row.actorUserId,
    targetType: row.targetType as AuditTargetType,
    targetId: row.targetId,
    counts: (row.counts ?? {}) as Record<string, number>,
    requestId: row.requestId,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Reads the audit trail for `GET /audit` (spec 39). Newest first, keyset-paged on (time, id). The time is truncated to
 * the millisecond both in the order and in the cursor, so the cursor compares exactly against the rows it came from.
 * Every read runs in the caller's tenant transaction, so RLS hides other tenants' rows as well as the explicit filter.
 * The IP hash is not selected: it is internal to the audit trail.
 */
@Injectable()
export class AuditQueryService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async list(tenantId: string, query: ListAuditQuery): Promise<AuditEventPage> {
    const cursor = query.cursor ?? null;
    const rows = await this.prisma.forCurrentTenant(
      (tx) => tx.$queryRaw<AuditRow[]>`
        SELECT id, action, actor_user_id AS "actorUserId", entity_type AS "targetType", entity_id AS "targetId",
               counts, request_id AS "requestId", created_at AS "createdAt"
          FROM audit_events
         WHERE tenant_id = ${tenantId}::uuid
           AND (${query.action ?? null}::text IS NULL OR action = ${query.action ?? null}::text)
           AND (${query.actorUserId ?? null}::uuid IS NULL OR actor_user_id = ${query.actorUserId ?? null}::uuid)
           AND (${cursor?.createdAt ?? null}::timestamptz IS NULL
                OR (date_trunc('milliseconds', created_at), id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
         ORDER BY date_trunc('milliseconds', created_at) DESC, id DESC
         LIMIT ${query.limit + 1}`,
    );

    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toRecord),
      nextCursor: rows.length > query.limit && last ? encodeAuditCursor({ createdAt: last.createdAt, id: last.id }) : null,
    };
  }
}
