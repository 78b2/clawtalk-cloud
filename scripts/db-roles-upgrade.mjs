#!/usr/bin/env node
// Brings the roles of an EXISTING Postgres volume up to date (spec 21 §4, D15): `pnpm db:roles`.
//
// infra/postgres/init/01-roles.sh only runs on an empty data volume, so roles added after Sprint 1 must reach
// live databases some other way. This script runs the same role SQL, idempotently, as the `postgres` superuser
// through `docker compose exec -T postgres psql` (no password needed: the container's local socket trusts it,
// and nothing secret is passed on the command line). Roles are cluster-wide, so one run covers both
// `azidtalk` and `azidtalk_test`.
//
// Run it BEFORE `prisma migrate deploy` of the sprint3 migrations: the `sprint3_rls` migration raises
// "role azid_lookup missing: run pnpm db:roles" otherwise.
//
// Safe to re-run: CREATE only when missing, then ALTER/GRANT re-assert the exact attributes and membership
// options, then a check fails the run if anything differs from the contract.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SQL = String.raw`
\set ON_ERROR_STOP 1
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'azid_lookup') THEN
    CREATE ROLE azid_lookup NOLOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS NOCREATEDB NOINHERIT;
    RAISE NOTICE 'db-roles: created azid_lookup';
  ELSE
    RAISE NOTICE 'db-roles: azid_lookup already exists';
  END IF;
END $$;
-- Re-assert the attributes in case the role was created by hand with different ones.
ALTER ROLE azid_lookup NOLOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS NOCREATEDB NOINHERIT PASSWORD NULL;
-- SET TRUE: the owner may hand function ownership to azid_lookup (PG16+ requires it for ALTER ... OWNER TO).
-- INHERIT FALSE: the lookup_read policies (TO azid_lookup) must not apply to the owner's own queries.
-- Re-granting an existing membership updates its options.
GRANT azid_lookup TO azid_owner WITH INHERIT FALSE, SET TRUE;

-- Contract check: fail the run if anything differs.
DO $$
DECLARE r record; n int;
BEGIN
  SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit INTO r
    FROM pg_roles WHERE rolname = 'azid_lookup';
  IF r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolinherit THEN
    RAISE EXCEPTION 'db-roles: azid_lookup has unexpected attributes';
  END IF;
  SELECT count(*) INTO n FROM pg_auth_members m
    JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
   WHERE g.rolname = 'azid_lookup' AND u.rolname = 'azid_owner' AND NOT m.inherit_option AND m.set_option;
  IF n <> 1 THEN RAISE EXCEPTION 'db-roles: azid_owner membership in azid_lookup is not (INHERIT FALSE, SET TRUE)'; END IF;
  SELECT count(*) INTO n FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member
    JOIN pg_roles g ON g.oid = m.roleid
   WHERE (g.rolname = 'azid_lookup' AND u.rolname <> 'azid_owner') OR u.rolname IN ('azid_lookup', 'azid_app');
  IF n <> 0 THEN RAISE EXCEPTION 'db-roles: unexpected role memberships for azid_lookup/azid_app'; END IF;
  RAISE NOTICE 'db-roles: OK';
END $$;
`;

const res = spawnSync(
  'docker',
  ['compose', 'exec', '-T', 'postgres', 'psql', '-X', '-q', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
  { cwd: repoRoot, input: SQL, encoding: 'utf8' },
);
if (res.error) {
  process.stderr.write(`db-roles: could not run docker: ${res.error.message}\n`);
  process.exit(1);
}
process.stdout.write(res.stdout ?? '');
process.stderr.write(res.stderr ?? '');
if (res.status !== 0) {
  process.stderr.write(`db-roles: FAILED (exit ${res.status}). Is the stack up (\`pnpm infra:up\`)?\n`);
  process.exit(res.status ?? 1);
}
process.stdout.write('db-roles: roles are up to date\n');
