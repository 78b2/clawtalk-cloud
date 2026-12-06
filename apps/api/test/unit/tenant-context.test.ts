// Spec 21 D18 & §11.1 TenantContext (U) — AsyncLocalStorage isolation, single-bind invariant.
//
// CONTRACT (QA, Sprint 3) for WP2 (`apps/api/src/common/tenant-context/tenant-context.ts`):
// - Exports `MissingTenantContextError`, `TenantContextAlreadyBoundError`, `TenantContext`:
//     run<T>(fn: () => T): T
//     bind(tenantId: TenantId): void
//     require(): TenantId
//     get(): TenantId | undefined
// - and NOTHING else. `bind()` is the only way to fill the context (once per `run`). A `runWithTenant(id, fn)` existed
//   and was removed: it bypassed bind-once and the repo rule that limits `bind` callers to auth.guard.ts and
//   realtime.gateway.ts. Token-less code (ESL, login, refresh, workers) uses `prisma.withTenant(id, fn)` (D18).
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MissingTenantContextError,
  TenantContext,
  TenantContextAlreadyBoundError,
} from '../../src/common/tenant-context/tenant-context.js';
import type { TenantId } from '../../src/database/tenant-id.js';

describe('3 TenantContext (D18)', () => {
  it('`require()` throws `MissingTenantContextError` outside a context and before `bind()`', () => {
    const tc = new TenantContext();
    expect(() => tc.require()).toThrow(MissingTenantContextError);
    expect(tc.get()).toBeUndefined();
    tc.run(() => {
      expect(() => tc.require()).toThrow(MissingTenantContextError);
      expect(tc.get()).toBeUndefined();
    });
  });

  it('binding twice in the same context throws `TenantContextAlreadyBoundError`', () => {
    const tc = new TenantContext();
    const idA = randomUUID() as TenantId;
    const idB = randomUUID() as TenantId;
    tc.run(() => {
      tc.bind(idA);
      expect(tc.require()).toBe(idA);
      expect(() => tc.bind(idB)).toThrow(TenantContextAlreadyBoundError);
      expect(() => tc.bind(idA)).toThrow(TenantContextAlreadyBoundError);
      expect(tc.require()).toBe(idA);
    });
  });

  it('exposes no second way to bind: the public surface is exactly run/bind/get/require', () => {
    const methods = (o: object) =>
      Object.getOwnPropertyNames(o)
        .filter((k) => k !== 'constructor')
        .sort();
    expect(methods(TenantContext.prototype)).toEqual(['bind', 'get', 'require', 'run']);
    // No static helpers (e.g. a `TenantContext.runWithTenant` / `with` / `enter`).
    expect(Object.getOwnPropertyNames(TenantContext).filter((k) => !['length', 'name', 'prototype'].includes(k))).toEqual([]);
    // Instances carry only the private ALS, and no inherited helper beyond Object's.
    const tc = new TenantContext();
    expect(Object.getPrototypeOf(TenantContext.prototype)).toBe(Object.prototype);
    for (const k of Object.keys(tc)) expect(typeof (tc as unknown as Record<string, unknown>)[k], k).not.toBe('function');
    expect('runWithTenant' in tc).toBe(false);
    // `run` takes only the callback (no tenant argument) and opens an UNBOUND store.
    expect(TenantContext.prototype.run.length).toBe(1);
    const id = randomUUID() as TenantId;
    const runAny = tc.run.bind(tc) as unknown as (a: unknown, b?: unknown) => unknown;
    expect(() => runAny(id, () => undefined)).toThrow();
    tc.run(() => expect(tc.get()).toBeUndefined());
  });

  it('100 interleaved async flows each keep their own tenant context', async () => {
    const tc = new TenantContext();
    const ids = Array.from({ length: 100 }, () => randomUUID() as TenantId);
    const seen = await Promise.all(
      ids.map(
        (id, i) =>
          new Promise<{ expected: TenantId; got1: TenantId; got2: TenantId }>((resolve) => {
            void tc.run(async () => {
              await new Promise((r) => setTimeout(r, (i * 7) % 19));
              tc.bind(id);
              const got1 = tc.require();
              await new Promise((r) => setTimeout(r, (i * 11) % 23));
              const got2 = tc.require();
              resolve({ expected: id, got1, got2 });
            });
          }),
      ),
    );
    for (const r of seen) {
      expect(r.got1).toBe(r.expected);
      expect(r.got2).toBe(r.expected);
    }
    expect(() => tc.require()).toThrow(MissingTenantContextError);
  });
});
