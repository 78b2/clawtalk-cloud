// Spec 21 D16, D17 & §11.1 RBAC (U) — full 4x4 role rank matrix and single AuthGuard.
//
// CONTRACT (QA, Sprint 3) for WP2:
// - `apps/api/src/common/rbac/roles.ts`:
//     ROLE_RANK: Record<UserRole, number> (SUPER_ADMIN > ADMIN > SUPERVISOR > AGENT)
//     hasMinimumRole(actual: UserRole, required: UserRole): boolean
// - `apps/api/src/modules/auth/roles.decorator.ts`:
//     ROLES_KEY, Roles(minRole: UserRole)
// - `apps/api/src/modules/auth/auth.guard.ts`:
//     AuthGuard(verifier: AccessTokenVerifier, reflector: Reflector, tenantContext: TenantContext,
//               prisma: PrismaService, sessionLiveness: SessionLiveness)   (L1: live session + DB role and status)
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@azidtalk/shared-types';
import { describe, expect, it, vi } from 'vitest';
import { ROLE_RANK, hasMinimumRole } from '../../src/common/rbac/roles.js';
import { TenantContext } from '../../src/common/tenant-context/tenant-context.js';
import type { SessionLiveness } from '../../src/common/contracts/session-liveness.js';
import type { PrismaService } from '../../src/database/prisma.service.js';
import type { TenantId } from '../../src/database/tenant-id.js';
import type { AccessTokenVerifier } from '../../src/modules/auth/access-token.verifier.js';
import { AuthGuard } from '../../src/modules/auth/auth.guard.js';
import { IS_PUBLIC_KEY } from '../../src/modules/auth/public.decorator.js';
import { ROLES_KEY, Roles } from '../../src/modules/auth/roles.decorator.js';

const ORDERED_ROLES: readonly UserRole[] = [UserRole.AGENT, UserRole.SUPERVISOR, UserRole.ADMIN, UserRole.SUPER_ADMIN];

function mockContext(opts: {
  auth?: string;
  headers?: Record<string, string>;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Record<string, string>;
  handler?: object;
  cls?: object;
}): ExecutionContext {
  const req = {
    headers: { ...(opts.headers ?? {}), ...(opts.auth ? { authorization: opts.auth } : {}) },
    params: opts.params ?? {},
    query: opts.query ?? {},
    body: opts.body ?? {},
  };
  return {
    getHandler: () => (opts.handler ?? (() => undefined)) as never,
    getClass: () => (opts.cls ?? class Dummy {}) as never,
    switchToHttp: () => ({ getRequest: () => req }) as never,
  } as unknown as ExecutionContext;
}

describe('3 RBAC (D16, D17)', () => {
  it('enforces the full 4x4 rank matrix: SUPER_ADMIN > ADMIN > SUPERVISOR > AGENT', () => {
    expect(ROLE_RANK.SUPER_ADMIN).toBeGreaterThan(ROLE_RANK.ADMIN);
    expect(ROLE_RANK.ADMIN).toBeGreaterThan(ROLE_RANK.SUPERVISOR);
    expect(ROLE_RANK.SUPERVISOR).toBeGreaterThan(ROLE_RANK.AGENT);

    for (let actualIdx = 0; actualIdx < ORDERED_ROLES.length; actualIdx++) {
      for (let reqIdx = 0; reqIdx < ORDERED_ROLES.length; reqIdx++) {
        const actual = ORDERED_ROLES[actualIdx]!;
        const required = ORDERED_ROLES[reqIdx]!;
        expect(hasMinimumRole(actual, required), `${actual} vs ${required}`).toBe(actualIdx >= reqIdx);
      }
    }
  });

  it('`AuthGuard` allows any authenticated user when `@Roles` is absent, checks rank when present, and binds TenantContext only from the token', async () => {
    const tokenTenant = randomUUID() as TenantId;
    const spoofTenant = randomUUID();
    const sid = randomUUID();
    const sub = randomUUID();
    // L1: the rank check uses the role stored in the DATABASE; the token's role is ignored (set to the highest
    // below, so a guard that trusted it would let everything through).
    let activeRole: UserRole = UserRole.AGENT;

    const verifier = {
      verify: vi.fn(async () => ({ sub, tenantId: tokenTenant, role: UserRole.SUPER_ADMIN, sid })),
    } as unknown as AccessTokenVerifier;

    const reflector = new Reflector();
    const tc = new TenantContext();
    const { prisma, liveness, liveSessionUser, tenantsSeen } = fakeLiveSession(tc, () => ({
      role: activeRole,
      userStatus: 'ACTIVE',
      tenantStatus: 'ACTIVE',
    }));

    class Probe {
      @Roles(UserRole.SUPERVISOR)
      supOnly() {}
      anyAuth() {}
    }
    const supOnlyHandler = Object.getOwnPropertyDescriptor(Probe.prototype, 'supOnly')!.value as object;
    const anyAuthHandler = Object.getOwnPropertyDescriptor(Probe.prototype, 'anyAuth')!.value as object;

    const guard = new AuthGuard(verifier, reflector, tc, prisma, liveness);

    // No @Roles -> AGENT passes and TenantContext gets tokenTenant (never spoofed header).
    await tc.run(async () => {
      const ctx = mockContext({
        auth: 'Bearer valid',
        // §11.1 RBAC: nothing reads the tenant from headers, params, query or body.
        headers: { 'x-tenant-id': spoofTenant, 'x-azid-tenant': spoofTenant },
        params: { tenantId: spoofTenant, tenant: spoofTenant },
        query: { tenantId: spoofTenant },
        body: { tenantId: spoofTenant },
        handler: anyAuthHandler,
        cls: Probe,
      });
      expect(await guard.canActivate(ctx)).toBe(true);
      expect(tc.require()).toBe(tokenTenant);
      // The live-session lookup ran inside the token's tenant, for the token's sid and sub.
      expect(liveSessionUser).toHaveBeenLastCalledWith(expect.anything(), sid, sub);
      expect(tenantsSeen.at(-1)).toBe(tokenTenant);
      // req.user.role is the database role, not the token's SUPER_ADMIN.
      expect(ctx.switchToHttp().getRequest<{ user?: { role: UserRole } }>().user?.role).toBe(UserRole.AGENT);
    });

    // @Roles(SUPERVISOR) -> AGENT throws ForbiddenException; SUPERVISOR passes.
    await tc.run(async () => {
      activeRole = UserRole.AGENT;
      const ctx = mockContext({ auth: 'Bearer valid', handler: supOnlyHandler, cls: Probe });
      await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(ForbiddenException);
    });

    await tc.run(async () => {
      activeRole = UserRole.SUPERVISOR;
      const ctx = mockContext({ auth: 'Bearer valid', handler: supOnlyHandler, cls: Probe });
      expect(await guard.canActivate(ctx)).toBe(true);
    });

    // Public route skips verifier entirely.
    const pubFn = () => undefined;
    Reflect.defineMetadata(IS_PUBLIC_KEY, true, pubFn);
    expect(Reflect.getMetadata(ROLES_KEY, supOnlyHandler)).toBe(UserRole.SUPERVISOR);
    const pubCtx = mockContext({ handler: pubFn });
    const callsBefore = (verifier.verify as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(await guard.canActivate(pubCtx)).toBe(true);
    expect((verifier.verify as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore);
  });

  // L1: a valid, unexpired access token is not enough. The guard asks the database (one query, inside the token's
  // tenant) whether the session is live and the account enabled, and which role the user has NOW.
  it('L1 `AuthGuard`: dead session -> 401, disabled user/tenant -> 403 account_disabled, a demotion applies at once', async () => {
    const tenantId = randomUUID() as TenantId;
    const sid = randomUUID();
    const sub = randomUUID();
    const verifier = {
      verify: vi.fn(async () => ({ sub, tenantId, role: UserRole.ADMIN, sid })),
    } as unknown as AccessTokenVerifier;
    const tc = new TenantContext();
    let row: { role: UserRole; userStatus: string; tenantStatus: string } | null = null;
    const { prisma, liveness } = fakeLiveSession(tc, () => row);
    const guard = new AuthGuard(verifier, new Reflector(), tc, prisma, liveness);

    class Probe {
      @Roles(UserRole.SUPERVISOR)
      supOnly() {}
      anyAuth() {}
    }
    const sup = Object.getOwnPropertyDescriptor(Probe.prototype, 'supOnly')!.value as object;
    const any = Object.getOwnPropertyDescriptor(Probe.prototype, 'anyAuth')!.value as object;
    const attempt = (handler: object) => tc.run(() => guard.canActivate(mockContext({ auth: 'Bearer valid', handler, cls: Probe })));
    const statusOf = async (p: Promise<unknown>) =>
      p.then(
        () => 200,
        (e: { getStatus?: () => number; getResponse?: () => unknown }) => [e.getStatus?.(), e.getResponse?.()] as const,
      );

    // Revoked / expired / other user's session: liveSessionUser returns null.
    row = null;
    expect(await statusOf(attempt(any))).toEqual([401, { error: 'unauthorized' }]);

    for (const [userStatus, tenantStatus] of [
      ['SUSPENDED', 'ACTIVE'],
      ['INVITED', 'ACTIVE'],
      ['ACTIVE', 'SUSPENDED'],
    ] as const) {
      row = { role: UserRole.ADMIN, userStatus, tenantStatus };
      expect(await statusOf(attempt(any)), `${userStatus}/${tenantStatus}`).toEqual([403, { error: 'account_disabled' }]);
    }
    // DELINQUENT tenants may still work (D14).
    row = { role: UserRole.ADMIN, userStatus: 'ACTIVE', tenantStatus: 'DELINQUENT' };
    expect(await statusOf(attempt(sup))).toBe(200);

    // Token still says ADMIN, but the user was demoted to AGENT: @Roles(SUPERVISOR) is refused immediately.
    row = { role: UserRole.AGENT, userStatus: 'ACTIVE', tenantStatus: 'ACTIVE' };
    const demoted = await statusOf(attempt(sup));
    expect(Array.isArray(demoted) ? demoted[0] : demoted).toBe(403);
    expect(await statusOf(attempt(any))).toBe(200);
  });
});

/**
 * Fake PrismaService.forCurrentTenant (requires a bound TenantContext, like the real one, and records the tenant)
 * and a fake SessionLiveness whose `liveSessionUser` answers from `row()`.
 */
function fakeLiveSession(tc: TenantContext, row: () => { role: UserRole; userStatus: string; tenantStatus: string } | null) {
  const tenantsSeen: string[] = [];
  const liveSessionUser = vi.fn<SessionLiveness['liveSessionUser']>(async () => row());
  const prisma = {
    forCurrentTenant: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      tenantsSeen.push(tc.require());
      return fn({ fakeTx: true });
    }),
  } as unknown as PrismaService;
  const liveness = {
    isLive: vi.fn(async () => row() !== null),
    liveSessionUser,
  } as unknown as SessionLiveness;
  return { prisma, liveness, liveSessionUser, tenantsSeen };
}
