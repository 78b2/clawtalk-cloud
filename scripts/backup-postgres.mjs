#!/usr/bin/env node
// Sprint 12: PostgreSQL backup. pg_dump custom format (-Fc) through the compose `postgres` service.
// The dump is written as <name>.partial, read back with `pg_restore --list` to prove it is a readable archive, then
// renamed. Only then does it get a .sha256 file, and old dumps beyond the retention count are removed.
//
//   node scripts/backup-postgres.mjs
//
// Environment (all optional):
//   AZID_ENV_FILE       env file used for compose interpolation (default .env.prod)
//   AZID_COMPOSE_FILES  compose files, colon separated (default compose.yaml:compose.prod.yaml)
//   AZID_BACKUP_DIR     output directory (default backups/postgres, git-ignored)
//   AZID_BACKUP_KEEP    newest dumps to keep, integer >= 1 (default 14)
//   AZID_PG_DATABASE    database to dump (default azidtalk)
// stdout carries only the final dump path. Progress and errors go to stderr. No secret is read or printed.

import { createHash } from 'node:crypto';
import {
  createReadStream,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execInPostgres } from './lib/pg-compose.mjs';

/** Final dump names only. A `.partial` file never matches, so retention never touches an unverified dump. */
export const DUMP_PATTERN = /^azidtalk-\d{8}T\d{6}Z\.dump$/;

/** `azidtalk-YYYYMMDDTHHMMSSZ.dump` in UTC, so the names sort oldest first. */
export function backupFileName(date) {
  const stamp = date.toISOString().slice(0, 19).replace(/[-:]/g, '');
  return `azidtalk-${stamp}Z.dump`;
}

/** Names to delete: every dump except the newest `keep`. Non-dump names are never candidates. */
export function pruneCandidates(names, keep) {
  if (!Number.isInteger(keep) || keep < 1) throw new RangeError('keep must be an integer >= 1');
  return names
    .filter((n) => DUMP_PATTERN.test(n))
    .sort()
    .reverse()
    .slice(keep)
    .sort();
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function log(message) {
  process.stderr.write(`backup-postgres: ${message}\n`);
}

async function main(env = process.env) {
  const envFile = env.AZID_ENV_FILE ?? '.env.prod';
  if (!existsSync(envFile)) throw new Error(`env file not found: ${envFile}`);
  const keep = Number(env.AZID_BACKUP_KEEP ?? 14);
  if (!Number.isInteger(keep) || keep < 1) throw new Error('AZID_BACKUP_KEEP must be an integer >= 1');
  const database = env.AZID_PG_DATABASE ?? 'azidtalk';
  if (!/^[a-z][a-z0-9_]{2,62}$/.test(database)) throw new Error('AZID_PG_DATABASE is not a valid identifier');

  const dir = path.resolve(env.AZID_BACKUP_DIR ?? path.join('backups', 'postgres'));
  mkdirSync(dir, { recursive: true });
  const name = backupFileName(new Date());
  const finalPath = path.join(dir, name);
  const partialPath = `${finalPath}.partial`;
  if (existsSync(finalPath)) throw new Error(`${name} already exists (two backups in the same second)`);

  log(`dumping database ${database} to ${name}`);
  const out = openSync(partialPath, 'w');
  let dump;
  try {
    dump = await execInPostgres(['pg_dump', '--username', 'postgres', '--dbname', database, '-Fc', '-Z', '6', '--no-password'], {
      stdout: out,
      env,
    });
  } finally {
    closeSync(out);
  }
  if (dump.code !== 0) {
    rmSync(partialPath, { force: true });
    throw new Error(`pg_dump failed with exit ${dump.code}: ${dump.stderr}`);
  }

  const input = openSync(partialPath, 'r');
  let listed;
  try {
    listed = await execInPostgres(['pg_restore', '--list', '--no-password'], { stdin: input, env });
  } finally {
    closeSync(input);
  }
  if (listed.code !== 0) {
    rmSync(partialPath, { force: true });
    throw new Error(`the dump is not a readable archive (pg_restore --list exit ${listed.code})`);
  }

  renameSync(partialPath, finalPath);
  const digest = await sha256File(finalPath);
  writeFileSync(`${finalPath}.sha256`, `${digest}  ${name}\n`);

  for (const old of pruneCandidates(readdirSync(dir), keep)) {
    rmSync(path.join(dir, old), { force: true });
    rmSync(path.join(dir, `${old}.sha256`), { force: true });
    log(`pruned ${old} (retention ${keep})`);
  }
  log(`ok: ${name}, ${statSync(finalPath).size} bytes, sha256 ${digest}`);
  process.stdout.write(`${finalPath}\n`);
}

const isMain = process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    log(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
