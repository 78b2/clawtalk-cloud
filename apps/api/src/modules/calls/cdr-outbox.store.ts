import { parseTenantId, type TenantId } from '../../database/tenant-id.js';
import type { PrismaService } from '../../database/prisma.service.js';
import { parseOutboxPayload } from '../outbox/outbox-row.js';
import { OutboxStore, type OutboxEntry } from '../outbox/outbox-store.js';

interface OutboxRawRow {
  seq: bigint;
  tenant_id: string;
  cdr_id: string;
  payload: unknown;
}

/**
 * Postgres side of the CDR outbox (spec 26, task 7.8). It lives in `calls/` because it is the CDR data path.
 *
 * - `deliverBatch` runs in `withTenant`, so RLS (FORCE) limits the batch to one tenant. The rows are locked with
 *   FOR UPDATE SKIP LOCKED, so two API replicas never claim the same row at the same time.
 * - The rows are marked sent with the same transaction that holds the locks. If `deliver` throws, the transaction
 *   rolls back and the rows stay unsent.
 */
export class PgCdrOutboxStore extends OutboxStore {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async listTenantIds(): Promise<readonly TenantId[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`SELECT outbox_tenant_ids() AS id`;
    return rows.map((r) => parseTenantId(r.id));
  }

  deliverBatch(
    tenantId: TenantId,
    limit: number,
    deliver: (entries: readonly OutboxEntry[]) => Promise<void>,
  ): Promise<number> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const rows = await tx.$queryRaw<OutboxRawRow[]>`
        SELECT seq, tenant_id, cdr_id, payload
          FROM cdr_outbox
         WHERE sent_at IS NULL
         ORDER BY seq
         LIMIT ${limit}
           FOR UPDATE SKIP LOCKED`;
      if (rows.length === 0) return 0;

      const entries: OutboxEntry[] = rows.map((r) => ({
        seq: Number(r.seq),
        tenantId: parseTenantId(r.tenant_id),
        cdrId: r.cdr_id,
        payload: parseOutboxPayload(r.payload),
      }));
      await deliver(entries);

      await tx.cdrOutbox.updateMany({
        where: { seq: { in: rows.map((r) => r.seq) } },
        data: { sentAt: new Date() },
      });
      return entries.length;
    });
  }

  async recordFailure(tenantId: TenantId, limit: number, message: string): Promise<void> {
    await this.prisma.withTenant(
      tenantId,
      (tx) => tx.$executeRaw`
        UPDATE cdr_outbox
           SET attempts = attempts + 1, last_error = ${message.slice(0, 256)}
         WHERE seq IN (SELECT seq FROM cdr_outbox WHERE sent_at IS NULL ORDER BY seq LIMIT ${limit})`,
    );
  }
}
