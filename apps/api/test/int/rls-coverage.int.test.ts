// Spec 19 §8 1.3 rls-coverage.int.test.ts (I, catalog-driven)
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ownerPool, type PgPool } from '../helpers/db.js';
import { describeDb } from '../helpers/env.js';

describeDb('1.3 rls-coverage', () => {
  let owner: PgPool;
  beforeAll(() => {
    owner = ownerPool();
  });
  afterAll(async () => {
    await owner?.end();
  });

  it('every public table with a `tenant_id` column, plus `tenants`, has `relrowsecurity`, `relforcerowsecurity`, and a policy with both USING and WITH CHECK', async () => {
    const { rows: tables } = await owner.query<{ relname: string; rls: boolean; force: boolean }>(
      `SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS force
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
          AND (c.relname = 'tenants' OR EXISTS (
                SELECT 1 FROM pg_attribute a
                 WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped))
        ORDER BY c.relname`,
    );
    const names = tables.map((t) => t.relname);
    expect(names).toEqual(expect.arrayContaining(['tenants', 'users', 'sip_extensions']));
    // Spec 21 §4 & Sprint 5: tenant tables are covered too.
    expect(names).toEqual(
      expect.arrayContaining([
        'auth_sessions',
        'refresh_tokens',
        'cdrs',
        'call_flows',
        'did_numbers',
        'ring_groups',
        'ring_group_members',
        'voicemails',
        'call_recordings',
      ]),
    );

    const { rows: policies } = await owner.query<{
      tablename: string;
      policyname: string;
      cmd: string;
      qual: string | null;
      with_check: string | null;
    }>(`SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public'`);
    const problems: string[] = [];
    for (const t of tables) {
      if (!t.rls) problems.push(`${t.relname}: ROW LEVEL SECURITY not enabled`);
      if (!t.force) problems.push(`${t.relname}: ROW LEVEL SECURITY not FORCEd`);
      const own = policies.filter((p) => p.tablename === t.relname);
      const full = own.filter((p) => p.cmd === 'ALL' && p.qual !== null && p.with_check !== null);
      if (full.length === 0) problems.push(`${t.relname}: no FOR ALL policy with both USING and WITH CHECK (have ${JSON.stringify(own)})`);
      for (const p of full) {
        if (!/app_current_tenant_id\(\)/.test(p.qual!) || !/app_current_tenant_id\(\)/.test(p.with_check!)) {
          problems.push(`${t.relname}.${p.policyname}: policy does not use app_current_tenant_id()`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  // Spec 21 §4 / §16: "It allows exactly the two lookup_read SELECT policies TO azid_lookup". Every other policy on
  // a public table must be a tenant policy that applies to everyone (PUBLIC) and filters on app_current_tenant_id()
  // in both USING and WITH CHECK. A permissive policy is OR-ed with the tenant one, so any extra policy is a leak.
  it('3: the only non-tenant policies are exactly `users.lookup_read` and `tenants.lookup_read` (SELECT, TO azid_lookup, USING true)', async () => {
    const { rows } = await owner.query<{
      tablename: string;
      policyname: string;
      permissive: string;
      roles: string[] | string;
      cmd: string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
         FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename, policyname`,
    );
    const roleList = (r: string[] | string) => (Array.isArray(r) ? r : String(r).replace(/[{}]/g, '').split(',')).filter(Boolean).sort();
    const isTenantPolicy = (p: (typeof rows)[number]) =>
      p.cmd === 'ALL' &&
      JSON.stringify(roleList(p.roles)) === JSON.stringify(['public']) &&
      p.qual !== null &&
      p.with_check !== null &&
      /app_current_tenant_id\(\)/.test(p.qual) &&
      /app_current_tenant_id\(\)/.test(p.with_check);
    const nonTenant = rows
      .filter((p) => !isTenantPolicy(p))
      .map((p) => ({
        table: p.tablename,
        name: p.policyname,
        permissive: p.permissive,
        roles: roleList(p.roles),
        cmd: p.cmd,
        qual: p.qual,
        withCheck: p.with_check,
      }));
    expect(nonTenant).toEqual([
      {
        table: 'did_numbers',
        name: 'lookup_read',
        permissive: 'PERMISSIVE',
        roles: ['azid_lookup'],
        cmd: 'SELECT',
        qual: 'true',
        withCheck: null,
      },
      {
        table: 'tenants',
        name: 'lookup_read',
        permissive: 'PERMISSIVE',
        roles: ['azid_lookup'],
        cmd: 'SELECT',
        qual: 'true',
        withCheck: null,
      },
      {
        table: 'users',
        name: 'lookup_read',
        permissive: 'PERMISSIVE',
        roles: ['azid_lookup'],
        cmd: 'SELECT',
        qual: 'true',
        withCheck: null,
      },
    ]);
    // Control: the tenant policies exist and were classified as such (so the filter above is not vacuous).
    expect(rows.filter(isTenantPolicy).map((p) => p.tablename)).toEqual(
      expect.arrayContaining([
        'auth_sessions',
        'cdrs',
        'refresh_tokens',
        'sip_extensions',
        'users',
        'call_flows',
        'did_numbers',
        'ring_groups',
        'ring_group_members',
        'voicemails',
        'call_recordings',
      ]),
    );
  });

  it('3: `azid_lookup` reads only the columns the definer functions need (column grants, no table-wide SELECT)', async () => {
    // Catalog ACLs, not information_schema (which hides grants to roles the owner does not inherit).
    const { rows } = await owner.query<{ table_name: string; column_name: string }>(
      `SELECT c.relname AS table_name, a.attname AS column_name
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL aclexplode(a.attacl) x
        WHERE n.nspname = 'public' AND x.grantee = 'azid_lookup'::regrole AND x.privilege_type = 'SELECT'
        ORDER BY 1, 2`,
    );
    expect(rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
      'did_numbers.call_flow_id',
      'did_numbers.enabled',
      'did_numbers.id',
      'did_numbers.number',
      'did_numbers.tenant_id',
      'did_numbers.tenant_slug',
      'tenants.id',
      'tenants.slug',
      'tenants.status',
      'users.email',
      'users.id',
      'users.password_hash',
      'users.role',
      'users.status',
      'users.tenant_id',
    ]);
    const { rows: tablePriv } = await owner.query<{ table_name: string; privilege_type: string }>(
      `SELECT c.relname AS table_name, x.privilege_type
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL aclexplode(c.relacl) x
        WHERE n.nspname = 'public' AND x.grantee = 'azid_lookup'::regrole`,
    );
    expect(tablePriv).toEqual([]);
  });

  it('`app_current_tenant_id()` maps unset/empty to NULL and is executable by `azid_app`', async () => {
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      expect((await client.query('SELECT app_current_tenant_id() AS t')).rows[0].t).toBeNull();
      await client.query(`SELECT set_config('app.current_tenant_id', '', true)`);
      expect((await client.query('SELECT app_current_tenant_id() AS t')).rows[0].t).toBeNull();
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const { rows } = await owner.query(`SELECT has_function_privilege('azid_app', 'public.app_current_tenant_id()', 'EXECUTE') AS ok`);
    expect(rows[0].ok).toBe(true);
  });
});
