import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';
import { parseTenantId, type TenantId } from '../../database/tenant-id.js';

export class MissingTenantContextError extends Error {
  constructor(message = 'Tenant context has not been established for the current execution flow') {
    super(message);
    this.name = 'MissingTenantContextError';
  }
}

export class TenantContextAlreadyBoundError extends Error {
  constructor(message = 'Tenant context is already bound for the current execution flow') {
    super(message);
    this.name = 'TenantContextAlreadyBoundError';
  }
}

interface TenantStore {
  tenantId?: TenantId;
}

/**
 * Per-request AsyncLocalStorage tenant binding (spec 21 D18).
 * HTTP middleware opens a fresh empty store via `run(...)`; `AuthGuard` (or the WS gateway, inside its own
 * `run`) binds `tenantId` once from the verified access token. A second `bind` in the same store throws.
 */
@Injectable()
export class TenantContext {
  private readonly als = new AsyncLocalStorage<TenantStore>();

  run<T>(fn: () => T): T {
    return this.als.run({}, fn);
  }

  bind(tenantId: TenantId): void {
    const store = this.als.getStore();
    if (!store) {
      throw new MissingTenantContextError('Cannot bind tenant outside an active TenantContext.run(...) scope');
    }
    if (store.tenantId !== undefined) {
      throw new TenantContextAlreadyBoundError();
    }
    store.tenantId = parseTenantId(tenantId);
  }

  get(): TenantId | undefined {
    return this.als.getStore()?.tenantId;
  }

  require(): TenantId {
    const tenantId = this.get();
    if (tenantId === undefined) {
      throw new MissingTenantContextError();
    }
    return tenantId;
  }
  // Deliberately no `runWithTenant(id, fn)`: it would be a second way to fill the context that skips the
  // bind-once rule and the repo test that limits `bind` to auth.guard.ts / realtime.gateway.ts. Code that knows
  // its tenant without a token (ESL, login, refresh, workers) calls `prisma.withTenant(id, fn)` explicitly (D18).
}
