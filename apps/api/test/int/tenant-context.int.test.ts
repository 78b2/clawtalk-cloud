// Spec 19 §8 1.3 tenant-context.int.test.ts (I) — `PrismaService.withTenant` (transaction-local set_config).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidTenantIdError, tenantIdSchema, type TenantId } from '../../src/database/tenant-id.js';
import { ownerPool, resetDb, seedTenants, userIds, extensionIds, type PgPool, type Seed } from '../helpers/db.js';
import { describeDb } from '../helpers/env.js';
import { createPrisma, sessionInfo, type TestPrisma } from '../helpers/prisma.js';

const BAD_IDS = [
  "x'; DROP TABLE users;--",
  '',
  'not-a-uuid',
  '1',
  '123e4567-e89b-12d3-a456-42661417400', // one char short
  '123e4567-e89b-12d3-a456-4266141740000', // one char long
  'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz',
  "00000000-0000-4000-8000-000000000000' OR '1'='1",
];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('1.3 tenant-context — input validation (no database needed)', () => {
  it("`withTenant` rejects a value that isn't a UUID (including `x'; DROP TABLE users;--`) with `InvalidTenantIdError`, without issuing a query", async () => {
    // An unreachable database: if withTenant issued any query it would fail with a connection error instead.
    const prisma = createPrisma({ max: 1, connectionString: 'postgresql://nobody:nothing@127.0.0.1:1/none' });
    // Spies are a second line of evidence; if the client's methods can't be spied on, the unreachable URL still proves it.
    const trySpy = (name: '$transaction' | '$executeRaw' | '$queryRaw') => {
      try {
        return vi.spyOn(prisma, name as never);
      } catch {
        return null;
      }
    };
    const spies = [trySpy('$transaction'), trySpy('$executeRaw'), trySpy('$queryRaw')];
    try {
      for (const bad of BAD_IDS) {
        const fn = vi.fn(async () => 'should not run');
        // Deliberately unbranded (cast): the runtime check must still reject what the type system would.
        const outcome = Promise.resolve().then(() => prisma.withTenant(bad as TenantId, fn));
        await expect(outcome, JSON.stringify(bad)).rejects.toBeInstanceOf(InvalidTenantIdError);
        expect(fn).not.toHaveBeenCalled();
        expect(tenantIdSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      }
      for (const spy of spies) if (spy) expect(spy).not.toHaveBeenCalled();
      expect(tenantIdSchema.parse('123e4567-e89b-42d3-a456-426614174000')).toBe('123e4567-e89b-42d3-a456-426614174000');
    } finally {
      await prisma.$disconnect().catch(() => undefined);
    }
  });
});

describeDb('1.3 tenant-context', () => {
  let owner: PgPool;
  let seed: Seed;
  const clients: TestPrisma[] = [];
  const make = (max: number) => {
    const p = createPrisma({ max });
    clients.push(p);
    return p;
  };

  beforeAll(() => {
    owner = ownerPool();
  });
  afterAll(async () => {
    for (const p of clients) await p.$disconnect();
    await owner?.end();
  });
  beforeEach(async () => {
    await resetDb(owner);
    seed = await seedTenants(owner);
  });

  it('the injection string did not drop anything', async () => {
    const { rows } = await owner.query(`SELECT to_regclass('public.users') AS t`);
    expect(rows[0].t).not.toBeNull();
  });

  it("after it finishes, `current_setting('app.current_tenant_id', true)` on the same connection is empty", async () => {
    const prisma = make(1);
    const inside = await prisma.withTenant(seed.A.id, (tx) => sessionInfo(tx));
    expect(inside.tenant).toBe(seed.A.id);
    const after = await sessionInfo(prisma);
    expect(after.pid, 'max=1 must reuse the same backend').toBe(inside.pid);
    expect(after.tenant).toBe('');
  });

  it('an error inside the callback rolls back the write and leaks no context', async () => {
    const prisma = make(1);
    const newId = randomUUID();
    let pidInside = -1;
    await expect(
      prisma.withTenant(seed.A.id, async (tx) => {
        pidInside = (await sessionInfo(tx)).pid;
        await tx.user.create({
          data: { id: newId, tenantId: seed.A.id, email: 'rolled-back@tenanta.test', passwordHash: 'x', firstName: 'R', lastName: 'B' },
        });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const after = await sessionInfo(prisma);
    expect(after.pid).toBe(pidInside);
    expect(after.tenant).toBe('');
    const row = await prisma.withTenant(seed.A.id, (tx) => tx.user.findUnique({ where: { id: newId } }));
    expect(row).toBeNull();
  });

  it('pool max=1: two concurrent calls (A and B) each see only their own rows', async () => {
    const prisma = make(1);
    const [a, b] = await Promise.all([
      prisma.withTenant(seed.A.id, async (tx) => ({ users: await tx.user.findMany(), exts: await tx.sipExtension.findMany() })),
      prisma.withTenant(seed.B.id, async (tx) => ({ users: await tx.user.findMany(), exts: await tx.sipExtension.findMany() })),
    ]);
    expect(a.users.map((u: { id: string }) => u.id).sort()).toEqual(userIds(seed.A));
    expect(a.exts.map((e: { id: string }) => e.id).sort()).toEqual(extensionIds(seed.A));
    expect(b.users.map((u: { id: string }) => u.id).sort()).toEqual(userIds(seed.B));
    expect(b.exts.map((e: { id: string }) => e.id).sort()).toEqual(extensionIds(seed.B));
  });

  it('pool max=2: interleaved calls with `pg_sleep` each see only their own rows', async () => {
    const prisma = make(2);
    // Barriers force a real overlap: A is inside its transaction until B has read inside its own.
    const aInside = deferred();
    const bReadOnce = deferred();
    const [a, b] = await Promise.all([
      prisma.withTenant(seed.A.id, async (tx) => {
        const info = await sessionInfo(tx);
        aInside.resolve();
        await bReadOnce.promise;
        await tx.$executeRaw`SELECT pg_sleep(0.1)`; // $executeRaw: Prisma can't deserialize a `void` column
        return { info, users: await tx.user.findMany(), after: await sessionInfo(tx) };
      }),
      prisma.withTenant(seed.B.id, async (tx) => {
        await aInside.promise;
        const first = await tx.user.findMany();
        const info = await sessionInfo(tx);
        bReadOnce.resolve();
        await tx.$executeRaw`SELECT pg_sleep(0.1)`;
        return { info, first, users: await tx.user.findMany(), after: await sessionInfo(tx) };
      }),
    ]);
    expect(a.info.pid, 'calls must run on two different connections').not.toBe(b.info.pid);
    expect(a.users.map((u: { id: string }) => u.id).sort()).toEqual(userIds(seed.A));
    expect(b.first.map((u: { id: string }) => u.id).sort()).toEqual(userIds(seed.B));
    expect(b.users.map((u: { id: string }) => u.id).sort()).toEqual(userIds(seed.B));
    expect([a.info.tenant, a.after.tenant]).toEqual([seed.A.id, seed.A.id]);
    expect([b.info.tenant, b.after.tenant]).toEqual([seed.B.id, seed.B.id]);
  });

  it('pool max=4: 50 parallel calls across 2 tenants never return a row from the wrong tenant', async () => {
    const prisma = make(4);
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => {
        const t = i % 2 === 0 ? seed.A : seed.B;
        return prisma.withTenant(t.id, async (tx) => ({
          expected: t.id,
          setting: (await sessionInfo(tx)).tenant,
          users: await tx.user.findMany(),
          exts: await tx.sipExtension.findMany(),
        }));
      }),
    );
    const wrong: string[] = [];
    for (const [i, r] of results.entries()) {
      if (r.setting !== r.expected) wrong.push(`#${i}: setting ${r.setting}`);
      for (const u of r.users as Array<{ id: string; tenantId: string }>) if (u.tenantId !== r.expected) wrong.push(`#${i}: user ${u.id}`);
      for (const e of r.exts as Array<{ id: string; tenantId: string }>) if (e.tenantId !== r.expected) wrong.push(`#${i}: ext ${e.id}`);
      const t = r.expected === seed.A.id ? seed.A : seed.B;
      if (r.users.length !== userIds(t).length) wrong.push(`#${i}: ${r.users.length} users`);
      if (r.exts.length !== extensionIds(t).length) wrong.push(`#${i}: ${r.exts.length} extensions`);
    }
    expect(wrong).toEqual([]);
    expect(await sessionInfo(prisma).then((s) => s.tenant)).toBe('');
  });
});
