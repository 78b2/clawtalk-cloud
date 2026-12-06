#!/usr/bin/env node
// Sprint 12: restore a dump from scripts/backup-postgres.mjs into a NEW scratch database. Never into a live one.
//
//   node scripts/restore-postgres.mjs --file <dump> --database <new_name> [--expect-table <name>] [--drop-after]
//
// Steps: the archive must list cleanly; the target must not exist; `pg_restore --single-transaction --exit-on-error`
// restores it (roles and ownership come from the cluster, so azid_owner and azid_app must already exist); the optional
// table must exist; and every tenant table in `public` (a table with a tenant_id column) must have FORCE row level
// security. On failure the database is kept for inspection, unless --drop-after was given.
// Environment: AZID_ENV_FILE and AZID_COMPOSE_FILES, as in backup-postgres.mjs.

import { closeSync, existsSync, openSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { execInPostgres, psql } from './lib/pg-compose.mjs';

/** The live and test databases and the system databases are never restore targets. */
export const RESERVED_DATABASES = ['azidtalk', 'azidtalk_test', 'postgres', 'template0', 'template1'];

const IDENTIFIER = /^[a-z][a-z0-9_]{2,62}$/;
const TABLE = /^[a-z_][a-z0-9_]{0,62}$/;

/** Returns the name when it is a safe, new scratch database name; throws otherwise. */
export function assertRestoreTarget(name) {
  if (typeof name !== 'string' || !IDENTIFIER.test(name)) throw new Error('database name must match ^[a-z][a-z0-9_]{2,62}$');
  if (RESERVED_DATABASES.includes(name)) throw new Error(`refusing to restore into the reserved or live database name "${name}"`);
  return name;
}

/** Tenant tables in public that do not have both ENABLE and FORCE row level security. Must return 0. */
export const TENANT_RLS_GAP_SQL = `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`;

function log(message) {
  process.stderr.write(`restore-postgres: ${message}\n`);
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      file: { type: 'string' },
      database: { type: 'string' },
      'expect-table': { type: 'string' },
      'drop-after': { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (!values.file || !values.database)
    throw new Error('usage: --file <dump> --database <new_name> [--expect-table <name>] [--drop-after]');
  const database = assertRestoreTarget(values.database);
  if (values['expect-table'] !== undefined && !TABLE.test(values['expect-table'])) throw new Error('--expect-table is not a valid name');
  const file = path.resolve(values.file);
  if (!file.endsWith('.dump') || !existsSync(file) || !statSync(file).isFile())
    throw new Error(`dump not found or not a .dump file: ${values.file}`);
  const envFile = env.AZID_ENV_FILE ?? '.env.prod';
  if (!existsSync(envFile)) throw new Error(`env file not found: ${envFile}`);

  log(`checking the archive ${path.basename(file)}`);
  const input = openSync(file, 'r');
  let listed;
  try {
    listed = await execInPostgres(['pg_restore', '--list', '--no-password'], { stdin: input, env });
  } finally {
    closeSync(input);
  }
  if (listed.code !== 0) throw new Error(`the archive does not list cleanly (pg_restore --list exit ${listed.code})`);

  const exists = await psql(`SELECT 1 FROM pg_database WHERE datname = '${database}'`, { env });
  if (exists.code !== 0) throw new Error(`could not query pg_database: ${exists.stderr}`);
  if (exists.stdout !== '') throw new Error(`database ${database} already exists; pick a new name`);

  log(`creating ${database} (owner azid_owner)`);
  const created = await psql(`CREATE DATABASE "${database}" OWNER azid_owner`, { env });
  if (created.code !== 0) throw new Error(`CREATE DATABASE failed: ${created.stderr}`);

  log('restoring (single transaction, stops on the first error)');
  const restoreInput = openSync(file, 'r');
  let restored;
  try {
    restored = await execInPostgres(
      ['pg_restore', '--username', 'postgres', '--dbname', database, '--single-transaction', '--exit-on-error', '--no-password'],
      { stdin: restoreInput, env },
    );
  } finally {
    closeSync(restoreInput);
  }
  if (restored.code !== 0) throw new Error(`pg_restore failed (exit ${restored.code}): ${restored.stderr}`);

  const failures = [];
  if (values['expect-table'] !== undefined) {
    const table = values['expect-table'];
    const found = await psql(`SELECT to_regclass('public.${table}') IS NOT NULL`, { database, env });
    if (found.stdout !== 't') failures.push(`expected table public.${table} is missing`);
  }
  const gaps = await psql(TENANT_RLS_GAP_SQL, { database, env });
  if (gaps.code !== 0) failures.push(`could not check row level security: ${gaps.stderr}`);
  else if (gaps.stdout !== '0') failures.push(`${gaps.stdout} tenant table(s) lack ENABLE + FORCE row level security`);

  if (values['drop-after']) {
    const dropped = await psql(`DROP DATABASE "${database}"`, { env });
    if (dropped.code !== 0) failures.push(`DROP DATABASE failed: ${dropped.stderr}`);
  }
  if (failures.length > 0) {
    throw new Error(`restore checks failed: ${failures.join('; ')}`);
  }
  log(`ok: restored into ${database}${values['drop-after'] ? ' (dropped after the checks)' : ''}`);
}

const isMain = process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    log(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
