import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit, Optional } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { MissingTenantContextError, TenantContext } from '../common/tenant-context/tenant-context.js';
import { type Prisma, PrismaClient } from '../generated/prisma/client.js';
import { assertSafeDatabaseRole } from './db-role-check.js';
import { parseTenantId, type TenantId } from './tenant-id.js';

export interface PrismaServiceOptions {
  /** Runtime URL: must be the `azid_app` role (checked at boot). */
  connectionString: string;
  /** pg pool size. Defaults to 10. */
  max?: number;
}

const DEFAULT_POOL_MAX = 10;
/** Fail fast instead of hanging when Postgres is unreachable (pg's own default is "wait forever"). */
const CONNECTION_TIMEOUT_MS = 5_000;

/**
 * The Prisma client for the API, on the `pg` driver adapter.
 *
 * Tenant data is only reachable through `withTenant()` or `forCurrentTenant()`. Outside it, `app.current_tenant_id`
 * is unset and RLS shows zero rows, so forgetting the wrapper fails closed (ADR-0003).
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(
    options: PrismaServiceOptions,
    @Optional() @Inject(TenantContext) private readonly tenantContext?: TenantContext,
  ) {
    super({
      adapter: new PrismaPg({
        connectionString: options.connectionString,
        max: options.max ?? DEFAULT_POOL_MAX,
        connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      }),
    });
  }

  async onModuleInit(): Promise<void> {
    await assertSafeDatabaseRole(this);
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /**
   * Runs `fn` in one transaction with the tenant context set transaction-locally
   * (`set_config(..., true)`), so it reverts at COMMIT or ROLLBACK and never leaks to the next user of the
   * pooled connection.
   *
   * - `tenantId` must come from the verified JWT, never from client input. A non-UUID throws
   *   `InvalidTenantIdError` before any query is issued.
   * - Use only the `tx` client inside `fn`. The root client runs outside the transaction and sees no rows.
   * - If `fn` throws, the transaction is rolled back and the error is re-thrown.
   */
  async withTenant<T>(tenantId: TenantId, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    // Re-validated at runtime: the brand is erased, so a cast or `any` could still smuggle a bad value in.
    const id = parseTenantId(tenantId);
    return this.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${id}, true)`;
      return fn(tx);
    });
  }

  /**
   * Runs `fn` inside `withTenant(...)` for the currently bound `TenantContext` (HTTP request or WS connection).
   * Throws `MissingTenantContextError` when called outside an authenticated tenant scope (D18).
   */
  async forCurrentTenant<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    // async: a missing context is a rejected promise (never a synchronous throw), and no query is issued.
    if (!this.tenantContext) {
      throw new MissingTenantContextError('PrismaService was constructed without a TenantContext');
    }
    return this.withTenant(this.tenantContext.require(), fn);
  }
}
