import type { TenantId } from '../../database/tenant-id.js';
import type { CdrOutboxPayload } from './outbox-row.js';

/** An unsent outbox row, as the relay sees it. `seq` is the delivery order. */
export interface OutboxEntry {
  readonly seq: number;
  readonly tenantId: TenantId;
  readonly cdrId: string;
  readonly payload: CdrOutboxPayload;
}

/**
 * Where the relay reads and marks outbox rows. The Postgres implementation is `PgCdrOutboxStore` (calls module, because
 * it is the one place that opens a tenant transaction for CDR data). Tests use an in-memory fake.
 */
export abstract class OutboxStore {
  /**
   * Every tenant id, read across tenants through the SECURITY DEFINER function `outbox_tenant_ids()`. Used only to
   * decide which tenant to drain next. Row contents are never read this way.
   */
  abstract listTenantIds(): Promise<readonly TenantId[]>;

  /**
   * One transaction for one tenant. Claims up to `limit` unsent rows in seq order (row locks, SKIP LOCKED), calls
   * `deliver`, and marks the rows sent only if `deliver` resolves and the transaction commits. Any throw rolls the
   * whole batch back, so the rows stay unsent. Resolves to the number of rows delivered.
   */
  abstract deliverBatch(
    tenantId: TenantId,
    limit: number,
    deliver: (entries: readonly OutboxEntry[]) => Promise<void>,
  ): Promise<number>;

  /** Records a failed attempt on the next `limit` unsent rows (attempts + 1, last_error). Best effort. */
  abstract recordFailure(tenantId: TenantId, limit: number, message: string): Promise<void>;
}
