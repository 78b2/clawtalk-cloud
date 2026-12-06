// Spec 19 §8 1.3 rls-matrix.int.test.ts (I) — every case for both `users` and `sip_extensions`,
// tenants A and B seeded as owner via set_config. Also the §8 "Constraints" block.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  appPool,
  asOwner,
  errorText,
  expectSqlState,
  extensionIds,
  hasSqlState,
  insertExtension,
  insertTenant,
  insertUser,
  ownerPool,
  resetDb,
  seedTenants,
  userIds,
  type PgPool,
  type Seed,
  type SeedTenant,
} from '../helpers/db.js';
import { parseTenantId } from '../../src/database/tenant-id.js';
import { describeDb } from '../helpers/env.js';
import { createPrisma, sessionInfo, type TestPrisma } from '../helpers/prisma.js';

// Loose delegate shape so one table-driven suite covers both models.
interface Row {
  id: string;
  tenantId: string;
  [k: string]: unknown;
}
interface Delegate {
  findMany(args?: object): Promise<Row[]>;
  findUnique(args: object): Promise<Row | null>;
  create(args: object): Promise<Row>;
  update(args: object): Promise<Row>;
  updateMany(args: object): Promise<{ count: number }>;
  deleteMany(args: object): Promise<{ count: number }>;
}
type AnyClient = Record<string, unknown>;

interface TableCase {
  table: 'users' | 'sip_extensions';
  delegate: (c: unknown) => Delegate;
  ids: (t: SeedTenant) => string[];
  /** A row that is valid for tenant `owner` in every respect, placed in tenant `tenantId`. */
  newRow: (rowTenant: SeedTenant, tenantId: string) => Record<string, unknown>;
  /** Prisma update payload + the column it touches + its seeded value. */
  mutation: { data: Record<string, unknown>; column: string; seeded: (t: SeedTenant) => unknown };
}

const CASES: TableCase[] = [
  {
    table: 'users',
    delegate: (c) => (c as AnyClient)['user'] as Delegate,
    ids: userIds,
    newRow: (_t, tenantId) => ({
      tenantId,
      email: `new-${randomUUID()}@example.test`,
      passwordHash: 'x',
      firstName: 'New',
      lastName: 'Row',
    }),
    mutation: { data: { firstName: 'pwned' }, column: 'first_name', seeded: (t) => t.users[0]!.firstName },
  },
  {
    table: 'sip_extensions',
    delegate: (c) => (c as AnyClient)['sipExtension'] as Delegate,
    ids: extensionIds,
    newRow: (t, tenantId) => ({
      tenantId,
      userId: t.spare.id,
      extensionNumber: '1009',
      // L-a (spec 21 §4): sip_user = <slug>-<ext>, and (tenant_id, tenant_slug) must match the row's tenant.
      sipUser: `${t.slug}-1009`,
      tenantSlug: t.slug,
    }),
    mutation: { data: { enabled: false }, column: 'enabled', seeded: () => true },
  },
];

/** First seeded row id of a tenant for the table. */
const firstId = (c: TableCase, t: SeedTenant) => (c.table === 'users' ? t.users[0]!.id : t.extensions[0]!.id);

describeDb('1.3 rls-matrix', () => {
  let owner: PgPool;
  let app: PgPool;
  let prisma1: TestPrisma; // pool max=1
  let prisma: TestPrisma; // pool max=4
  let seed: Seed;

  beforeAll(async () => {
    owner = ownerPool();
    app = appPool();
    prisma1 = createPrisma({ max: 1 });
    prisma = createPrisma({ max: 4 });
  });
  afterAll(async () => {
    await prisma1?.$disconnect();
    await prisma?.$disconnect();
    await owner?.end();
    await app?.end();
  });
  beforeEach(async () => {
    await resetDb(owner);
    seed = await seedTenants(owner);
  });

  const ownerRow = (t: SeedTenant, table: string, id: string) =>
    asOwner(
      owner,
      t.id,
      async (c) => (await c.query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0] as Record<string, unknown> | undefined,
    );

  describe('tenant context unset', () => {
    it('`findMany` returns `[]` with no error (also for `tenants`)', async () => {
      await expect(prisma.tenant.findMany()).resolves.toEqual([]);
    });

    for (const c of CASES) {
      describe(c.table, () => {
        it('`findMany` returns `[]` with no error', async () => {
          await expect(c.delegate(prisma).findMany()).resolves.toEqual([]);
        });

        it("a connection that previously ran `withTenant` still returns `[]` (pool max=1, which tests the `''` revert)", async () => {
          const inside = await prisma1.withTenant(seed.A.id, async (tx) => ({
            rows: await c.delegate(tx).findMany(),
            info: await sessionInfo(tx),
          }));
          expect(inside.rows.map((r) => r.id).sort()).toEqual(c.ids(seed.A));
          const after = await sessionInfo(prisma1);
          expect(after.pid, 'max=1 must reuse the same backend').toBe(inside.info.pid);
          expect(after.tenant).toBe('');
          await expect(c.delegate(prisma1).findMany()).resolves.toEqual([]);
        });

        it('insert is rejected with 42501', async () => {
          await expectSqlState(c.delegate(prisma).create({ data: c.newRow(seed.A, seed.A.id) }), '42501');
        });
      });
    }
  });

  for (const c of CASES) {
    describe(`context A, rows owned by B — ${c.table}`, () => {
      it("`findMany` returns only A's rows", async () => {
        const rows = await prisma.withTenant(seed.A.id, (tx) => c.delegate(tx).findMany());
        expect(rows.map((r) => r.id).sort()).toEqual(c.ids(seed.A));
        expect(new Set(rows.map((r) => r.tenantId))).toEqual(new Set([seed.A.id]));
      });

      it("`findUnique` of B's id returns null", async () => {
        const row = await prisma.withTenant(seed.A.id, (tx) => c.delegate(tx).findUnique({ where: { id: firstId(c, seed.B) } }));
        expect(row).toBeNull();
      });

      it('insert with `tenant_id`=B is rejected', async () => {
        await expectSqlState(
          prisma.withTenant(seed.A.id, (tx) => c.delegate(tx).create({ data: c.newRow(seed.B, seed.B.id) })),
          '42501',
        );
        const count = await asOwner(
          owner,
          seed.B.id,
          async (cl) => (await cl.query(`SELECT count(*)::int AS n FROM ${c.table}`)).rows[0].n,
        );
        expect(count).toBe(c.ids(seed.B).length);
      });

      it("`updateMany` on B's id affects 0 rows, and B is unchanged", async () => {
        const id = firstId(c, seed.B);
        const res = await prisma.withTenant(seed.A.id, (tx) => c.delegate(tx).updateMany({ where: { id }, data: c.mutation.data }));
        expect(res.count).toBe(0);
        const row = await ownerRow(seed.B, c.table, id);
        expect(row?.[c.mutation.column]).toEqual(c.mutation.seeded(seed.B));
      });

      it("`deleteMany` on B's id affects 0 rows, and B still exists", async () => {
        const id = firstId(c, seed.B);
        const res = await prisma.withTenant(seed.A.id, (tx) => c.delegate(tx).deleteMany({ where: { id } }));
        expect(res.count).toBe(0);
        expect(await ownerRow(seed.B, c.table, id)).toBeDefined();
      });

      it("changing an A row's `tenant_id` to B is rejected", async () => {
        const id = c.table === 'users' ? seed.A.spare.id : firstId(c, seed.A);
        await expectSqlState(
          prisma.withTenant(seed.A.id, (tx) => c.delegate(tx).update({ where: { id }, data: { tenantId: seed.B.id } })),
          '42501',
        );
        const row = await ownerRow(seed.A, c.table, id);
        expect(row?.['tenant_id']).toBe(seed.A.id);
      });
    });
  }

  describe('other boundaries', () => {
    it('an extension in A that references a user in B fails on the composite FK', async () => {
      // Through the app (RLS on, context A)…
      await expectSqlState(
        prisma.withTenant(seed.A.id, (tx) =>
          tx.sipExtension.create({
            data: {
              tenantId: seed.A.id,
              userId: seed.B.spare.id,
              extensionNumber: '1009',
              sipUser: `${seed.A.slug}-1009`,
              tenantSlug: seed.A.slug,
            },
          }),
        ),
        '23503',
      );
      // …and as the owner, where only the FK stands in the way.
      await expectSqlState(
        asOwner(owner, seed.A.id, (cl) =>
          insertExtension(cl, {
            id: randomUUID(),
            tenantId: seed.A.id,
            userId: seed.B.spare.id,
            extensionNumber: '1009',
            sipUser: `${seed.A.slug}-1009`,
          }),
        ),
        '23503',
      );
    });

    it('the owner connection with no context sees 0 rows (FORCE)', async () => {
      for (const table of ['tenants', 'users', 'sip_extensions']) {
        const { rows } = await owner.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(rows[0].n, table).toBe(0);
      }
      // Control: with context A the owner does see A's rows, so the seed is there.
      const n = await asOwner(owner, seed.A.id, async (c) => (await c.query('SELECT count(*)::int AS n FROM users')).rows[0].n);
      expect(n).toBe(userIds(seed.A).length);
    });

    it('`azid_app` gets permission denied on INSERT, UPDATE and DELETE on `tenants`', async () => {
      const attempt = async (sql: string, params: unknown[]) => {
        const client = await app.connect();
        try {
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [seed.A.id]);
          await client.query(sql, params);
        } finally {
          await client.query('ROLLBACK').catch(() => undefined);
          client.release();
        }
      };
      for (const [sql, params] of [
        [`INSERT INTO tenants (id, name, slug, updated_at) VALUES ($1, 'X', 'xtenant', now())`, [seed.A.id]],
        [`UPDATE tenants SET name = 'pwned' WHERE id = $1`, [seed.A.id]],
        [`DELETE FROM tenants WHERE id = $1`, [seed.A.id]],
      ] as const) {
        const err = await expectSqlState(attempt(sql, [...params]), '42501');
        expect(String((err as Error).message)).toMatch(/permission denied/i);
      }
      // SELECT is granted (context A sees its own tenant).
      const own = await prisma.withTenant(seed.A.id, (tx) => tx.tenant.findMany());
      expect(own.map((t: { id: string }) => t.id)).toEqual([seed.A.id]);
    });
  });

  describe('constraints', () => {
    const newTenant = (slug: string) => {
      const id = randomUUID();
      return asOwner(owner, id, (c) => insertTenant(c, { id, slug, name: `Tenant ${slug}` }));
    };

    it('slug: `acme` is accepted; `Acme_Corp`, `ab` and 21-character slugs are rejected; duplicates are rejected', async () => {
      await expect(newTenant('acme')).resolves.toBeUndefined();
      await expect(newTenant('abc')).resolves.toBeUndefined();
      await expect(newTenant('a'.repeat(20))).resolves.toBeUndefined();
      for (const bad of ['Acme_Corp', 'ab', 'acme-corp', '']) {
        await expectSqlState(newTenant(bad), '23514');
      }
      // 21 chars: the VarChar(20) column rejects it with 22001 before the CHECK (23514) runs; either is a rejection.
      let tooLong: unknown;
      await newTenant('a'.repeat(21)).catch((e: unknown) => (tooLong = e));
      expect(tooLong, '21-character slug was accepted').toBeDefined();
      expect(
        hasSqlState(tooLong, '22001') || hasSqlState(tooLong, '23514'),
        `expected SQLSTATE 22001 or 23514, got: ${errorText(tooLong).slice(0, 300)}`,
      ).toBe(true);
      await expectSqlState(newTenant('acme'), '23505');
    });

    it('email: uppercase is rejected; duplicates are rejected', async () => {
      const addUser = (t: SeedTenant, email: string) =>
        asOwner(owner, t.id, (c) => insertUser(c, { id: randomUUID(), tenantId: t.id, email }));
      await expect(addUser(seed.A, 'fresh@tenanta.test')).resolves.toBeUndefined();
      await expectSqlState(addUser(seed.A, 'Upper@tenanta.test'), '23514');
      await expectSqlState(addUser(seed.A, seed.A.users[0]!.email), '23505');
      // Unique globally (login is by email), so another tenant can't reuse it either.
      await expectSqlState(addUser(seed.B, seed.A.users[0]!.email), '23505');
    });

    it('extension: `1001` is accepted; `1a` and `12` are rejected; a duplicate in the same tenant is rejected, while the same number in another tenant is accepted', async () => {
      const addExt = (t: SeedTenant, userId: string, extensionNumber: string) =>
        asOwner(owner, t.id, (c) =>
          insertExtension(c, {
            id: randomUUID(),
            tenantId: t.id,
            userId,
            extensionNumber,
            sipUser: `${t.slug}-${extensionNumber}`,
            tenantSlug: t.slug,
          }),
        );
      // Fresh tenant C whose user takes `1001`, which A and B already use: accepted (per-tenant uniqueness).
      const c = { id: randomUUID(), userId: randomUUID() };
      await asOwner(owner, c.id, async (cl) => {
        await insertTenant(cl, { id: c.id, slug: 'tenantc', name: 'Tenant C' });
        await insertUser(cl, { id: c.userId, tenantId: c.id, email: 'c1@tenantc.test' });
      });
      await expect(addExt({ ...seed.A, id: parseTenantId(c.id), slug: 'tenantc' }, c.userId, '1001')).resolves.toBeUndefined();
      for (const bad of ['1a', '12', '1234567', '']) {
        await expectSqlState(addExt(seed.A, seed.A.spare.id, bad), '23514');
      }
      await expectSqlState(addExt(seed.A, seed.A.spare.id, '1001'), '23505');
      await expect(addExt(seed.B, seed.B.spare.id, '123456')).resolves.toBeUndefined();
    });
  });
});
