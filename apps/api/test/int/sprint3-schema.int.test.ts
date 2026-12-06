// Spec 21 §4, D15 & §11.2 — Sprint 3 Schema, L-a, `azid_lookup` definer functions, and cross-tenant RLS (I).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  appPool,
  asOwner,
  expectSqlState,
  insertExtension,
  ownerPool,
  resetDb,
  seedTenants,
  type PgPool,
  type Seed,
} from '../helpers/db.js';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { describeDb } from '../helpers/env.js';
import { createPrisma, type TestPrisma } from '../helpers/prisma.js';

describeDb('3 Schema, L-a, azid_lookup and new-table RLS', () => {
  let owner: PgPool;
  let app: PgPool;
  let prisma: TestPrisma;
  let seed: Seed;

  beforeAll(() => {
    owner = ownerPool();
    app = appPool();
    prisma = createPrisma({ max: 2 });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await owner?.end();
    await app?.end();
  });

  beforeEach(async () => {
    await resetDb(owner);
    seed = await seedTenants(owner);
  });

  it('L-a: mismatched `sip_user` -> 23514, wrong `tenant_slug` -> 23503, updating referenced `tenants.slug` -> error', async () => {
    // Mismatched sip_user vs tenant_slug + extension_number -> CHECK 23514
    await expectSqlState(
      asOwner(owner, seed.A.id, (c) =>
        insertExtension(c, {
          id: randomUUID(),
          tenantId: seed.A.id,
          userId: seed.A.spare.id,
          extensionNumber: '1009',
          sipUser: `${seed.B.slug}-1009`,
          tenantSlug: seed.A.slug,
        }),
      ),
      '23514',
    );

    // Wrong tenant_slug for tenant_id -> composite FK 23503
    await expectSqlState(
      asOwner(owner, seed.A.id, (c) =>
        insertExtension(c, {
          id: randomUUID(),
          tenantId: seed.A.id,
          userId: seed.A.spare.id,
          extensionNumber: '1009',
          sipUser: `${seed.B.slug}-1009`,
          tenantSlug: seed.B.slug,
        }),
      ),
      '23503',
    );

    // Updating referenced tenants.slug -> ON UPDATE RESTRICT (23503)
    await expectSqlState(
      asOwner(owner, seed.A.id, (c) => c.query(`UPDATE tenants SET slug = 'renamed' WHERE id = $1`, [seed.A.id])),
      '23503',
    );
  });

  it('`azid_lookup` is NOLOGIN, no BYPASSRLS, owns exactly 4 functions and 0 tables; `azid_owner` does not inherit it', async () => {
    const { rows: role } = await owner.query<{ rolcanlogin: boolean; rolsuper: boolean; rolbypassrls: boolean; rolinherit: boolean }>(
      `SELECT rolcanlogin, rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = 'azid_lookup'`,
    );
    expect(role).toEqual([{ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolinherit: false }]);

    const { rows: fns } = await owner.query<{ proname: string; prosecdef: boolean; proconfig: string[] | null }>(
      `SELECT p.proname, p.prosecdef, p.proconfig
         FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND r.rolname = 'azid_lookup'
        ORDER BY p.proname`,
    );
    expect(fns.map((f) => f.proname)).toEqual(['auth_login_lookup', 'did_lookup_by_number', 'outbox_tenant_ids', 'tenant_id_by_slug']);
    for (const f of fns) {
      expect(f.prosecdef, `${f.proname} SECURITY DEFINER`).toBe(true);
      expect(f.proconfig, `${f.proname} pinned search_path`).toContain('search_path=pg_catalog, pg_temp');
    }

    const { rows: tables } = await owner.query(
      `SELECT c.relname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
        WHERE r.rolname = 'azid_lookup' AND c.relkind IN ('r','p','v','m','S','f')`,
    );
    expect(tables).toEqual([]);

    // azid_owner must still see 0 users without a tenant context (WITH INHERIT FALSE).
    const { rows: ownerUsers } = await owner.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
    expect(ownerUsers[0]!.n).toBe(0);
  });

  it('`azid_app` sees 0 users without a context, while `auth_login_lookup` and `tenant_id_by_slug` work safely', async () => {
    expect((await app.query('SELECT count(*)::int AS n FROM users')).rows[0].n).toBe(0);

    const targetEmail = seed.A.users[0]!.email;
    const { rows } = await app.query<{ user_id: string; tenant_id: string; tenant_slug: string }>(
      `SELECT user_id, tenant_id, tenant_slug FROM auth_login_lookup($1)`,
      [`  ${targetEmail.toUpperCase()}  `],
    );
    expect(rows).toEqual([{ user_id: seed.A.users[0]!.id, tenant_id: seed.A.id, tenant_slug: seed.A.slug }]);

    const { rows: slugRows } = await app.query<{ id: string | null }>(`SELECT tenant_id_by_slug($1) AS id`, [seed.B.slug]);
    expect(slugRows[0]!.id).toBe(seed.B.id);

    // SQL-injection-shaped email returns 0 rows.
    const { rows: inj } = await app.query(`SELECT * FROM auth_login_lookup($1)`, ["' OR '1'='1"]);
    expect(inj).toEqual([]);
  });

  it('cross-tenant RLS on `auth_sessions`, `refresh_tokens`, and `cdrs`: A sees 0 B rows, inserting B row gives 42501, and grants are tight', async () => {
    await resetDb(owner);
    const fx: AuthFixtures = await seedAuthFixtures(owner);

    const bSessionId = randomUUID();
    const bRefreshId = randomUUID();
    const bCdrId = randomUUID();
    const bCallId = randomUUID();
    const bLegId = randomUUID();
    const bHash = Buffer.alloc(32, 0xaa);

    await asOwner(owner, fx.B.id, async (c) => {
      await c.query(
        `INSERT INTO auth_sessions (id, tenant_id, user_id, absolute_expires_at)
         VALUES ($1, $2, $3, now() + interval '1 day')`,
        [bSessionId, fx.B.id, fx.B.agent1.id],
      );
      await c.query(
        `INSERT INTO refresh_tokens (id, tenant_id, session_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '12 hours')`,
        [bRefreshId, fx.B.id, bSessionId, bHash],
      );
      await c.query(
        `INSERT INTO cdrs (id, tenant_id, call_id, leg_uuid, leg, fs_node, sip_user, started_at, ended_at, billsec, hangup_cause, disposition)
         VALUES ($1, $2, $3, $4, 'A', '127.0.0.1:8021', $5, now() - interval '5 seconds', now(), 5, 'NORMAL_CLEARING', 'ANSWERED')`,
        [bCdrId, fx.B.id, bCallId, bLegId, fx.B.agent1.sipUser],
      );
    });

    // Unset context -> 0 rows
    expect(await prisma.authSession.findMany()).toEqual([]);
    expect(await prisma.refreshToken.findMany()).toEqual([]);
    expect(await prisma.cdr.findMany()).toEqual([]);

    // Tenant A context -> 0 B rows and cross-tenant insert rejected with 42501
    await prisma.withTenant(fx.A.id, async (tx) => {
      expect(await tx.authSession.findMany()).toEqual([]);
      expect(await tx.refreshToken.findMany()).toEqual([]);
      expect(await tx.cdr.findMany()).toEqual([]);
    });

    await expectSqlState(
      prisma.withTenant(fx.A.id, (tx) =>
        tx.authSession.create({
          data: { tenantId: fx.B.id, userId: fx.B.agent1.id, absoluteExpiresAt: new Date(Date.now() + 60_000) },
        }),
      ),
      '42501',
    );
    await expectSqlState(
      prisma.withTenant(fx.A.id, (tx) =>
        tx.refreshToken.create({
          data: {
            tenantId: fx.B.id,
            sessionId: bSessionId,
            tokenHash: Buffer.alloc(32, 0xbb),
            expiresAt: new Date(Date.now() + 60_000),
          },
        }),
      ),
      '42501',
    );
    await expectSqlState(
      prisma.withTenant(fx.A.id, (tx) =>
        tx.cdr.create({
          data: {
            tenantId: fx.B.id,
            callId: randomUUID(),
            legUuid: randomUUID(),
            leg: 'A',
            fsNode: '127.0.0.1:8021',
            startedAt: new Date(),
            endedAt: new Date(),
            billsec: 0,
            hangupCause: 'NORMAL_CLEARING',
            disposition: 'ANSWERED',
          },
        }),
      ),
      '42501',
    );

    // Grants: no DELETE on auth_sessions/refresh_tokens, no UPDATE/DELETE on cdrs for azid_app.
    await expectSqlState(
      prisma.withTenant(fx.B.id, (tx) => tx.authSession.deleteMany({ where: { id: bSessionId } })),
      '42501',
    );
    await expectSqlState(
      prisma.withTenant(fx.B.id, (tx) => tx.refreshToken.deleteMany({ where: { id: bRefreshId } })),
      '42501',
    );
    await expectSqlState(
      prisma.withTenant(fx.B.id, (tx) => tx.cdr.updateMany({ where: { id: bCdrId }, data: { billsec: 99 } })),
      '42501',
    );
    await expectSqlState(
      prisma.withTenant(fx.B.id, (tx) => tx.cdr.deleteMany({ where: { id: bCdrId } })),
      '42501',
    );
  });
});
