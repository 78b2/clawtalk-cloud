import { Injectable } from '@nestjs/common';
import { UserRole } from '@azidtalk/shared-types';
import { z } from 'zod';
import { type LiveSessionUser, SessionLiveness } from '../../common/contracts/session-liveness.js';
import type { Prisma } from '../../generated/prisma/client.js';

const uuidSchema = z.string().uuid();
const roleSchema = z.enum(UserRole);

/**
 * Checks whether an `auth_sessions` row is still live under RLS using `FOR SHARE` so a concurrent logout/revoke
 * serializes until the enclosing transaction finishes (spec 21 §6, §12).
 */
@Injectable()
export class PrismaSessionLiveness extends SessionLiveness {
  override async isLive(tx: Prisma.TransactionClient, sessionId: string): Promise<boolean> {
    if (!uuidSchema.safeParse(sessionId).success) return false;
    const rows = await tx.$queryRaw<Array<{ ok: number }>>`
      SELECT 1 AS ok
      FROM auth_sessions
      WHERE id = ${sessionId}::uuid
        AND revoked_at IS NULL
        AND absolute_expires_at > now()
      FOR SHARE
    `;
    return rows.length > 0;
  }

  override async liveSessionUser(
    tx: Prisma.TransactionClient,
    sessionId: string,
    userId: string,
  ): Promise<LiveSessionUser | null> {
    if (!uuidSchema.safeParse(sessionId).success || !uuidSchema.safeParse(userId).success) return null;
    // All three tables are under RLS for the transaction's tenant, so another tenant's session matches nothing.
    const rows = await tx.$queryRaw<Array<{ role: string; user_status: string; tenant_status: string }>>`
      SELECT u.role::text AS role, u.status::text AS user_status, t.status::text AS tenant_status
      FROM auth_sessions s
      JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
      JOIN tenants t ON t.id = u.tenant_id
      WHERE s.id = ${sessionId}::uuid
        AND s.user_id = ${userId}::uuid
        AND s.revoked_at IS NULL
        AND s.absolute_expires_at > now()
    `;
    const row = rows[0];
    if (!row) return null;
    const role = roleSchema.safeParse(row.role);
    if (!role.success) return null;
    return { role: role.data, userStatus: row.user_status, tenantStatus: row.tenant_status };
  }
}
