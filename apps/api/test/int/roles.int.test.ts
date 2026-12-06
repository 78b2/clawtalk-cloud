// Spec 19 §8 1.3 roles.int.test.ts (I)
import { afterAll, beforeAll, expect, it } from 'vitest';
import pg from 'pg';
import { appPool, errorText, expectSqlState, ownerPool, type PgPool } from '../helpers/db.js';
import { TEST_DATABASE_URL, describeDb } from '../helpers/env.js';

describeDb('1.3 roles', () => {
  let owner: PgPool;
  let app: PgPool;

  beforeAll(() => {
    owner = ownerPool();
    app = appPool();
  });
  afterAll(async () => {
    await owner?.end();
    await app?.end();
  });

  it('the test URLs connect as `azid_app` (runtime) and `azid_owner` (migrate)', async () => {
    expect((await app.query<{ u: string }>('SELECT current_user AS u')).rows[0]!.u).toBe('azid_app');
    expect((await owner.query<{ u: string }>('SELECT current_user AS u')).rows[0]!.u).toBe('azid_owner');
  });

  it('`azid_app` is not a superuser, has no BYPASSRLS, and owns no table', async () => {
    const { rows } = await owner.query<{
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreaterole: boolean;
      rolcreatedb: boolean;
      rolinherit: boolean;
    }>(`SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit FROM pg_roles WHERE rolname = 'azid_app'`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolinherit: false });
    const owned = await owner.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
        WHERE r.rolname = 'azid_app' AND c.relkind IN ('r','p','v','m','S','f')`,
    );
    expect(owned.rows.map((r) => r.relname)).toEqual([]);
    // Membership would let it inherit/SET ROLE to the owner.
    const member = await owner.query(`SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = 'azid_app'`);
    expect(member.rowCount).toBe(0);
  });

  it('L8: `azid_app` cannot CONNECT to the `postgres` or `template1` databases', async () => {
    const { rows } = await owner.query<{ datname: string; can: boolean }>(
      `SELECT d AS datname, has_database_privilege('azid_app', d, 'CONNECT') AS can FROM unnest(ARRAY['postgres','template1']) AS d`,
    );
    expect(
      rows.filter((r) => r.can).map((r) => r.datname),
      'PUBLIC CONNECT not revoked (01-roles.sh; needs `docker compose down -v` to re-init)',
    ).toEqual([]);
    // And a real connection attempt is refused.
    for (const db of ['postgres', 'template1']) {
      const u = new URL(TEST_DATABASE_URL);
      u.pathname = `/${db}`;
      const client = new pg.Client({ connectionString: u.toString() });
      let err: unknown;
      try {
        await client.connect();
        await client.query('SELECT 1');
      } catch (e) {
        err = e;
      } finally {
        await client.end().catch(() => undefined);
      }
      expect(err, `azid_app connected to ${db}`).toBeDefined();
      expect(errorText(err), db).toMatch(/42501|permission denied|CONNECT privilege/i);
    }
  });

  it('`azid_owner` is not a superuser', async () => {
    const { rows } = await owner.query<{ rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean }>(
      `SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = 'azid_owner'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false });
  });

  it('`azid_app` has no privilege on `_prisma_migrations`', async () => {
    const exists = await owner.query(`SELECT to_regclass('public._prisma_migrations') AS t`);
    expect(exists.rows[0].t, '_prisma_migrations missing — run prisma migrate deploy').not.toBeNull();
    const { rows } = await owner.query<{ p: string; has: boolean }>(
      `SELECT p, has_table_privilege('azid_app', 'public._prisma_migrations', p) AS has
         FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p`,
    );
    expect(rows.filter((r) => r.has).map((r) => r.p)).toEqual([]);
    await expectSqlState(app.query('SELECT * FROM _prisma_migrations LIMIT 1'), '42501');
  });
});
