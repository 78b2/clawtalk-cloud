#!/usr/bin/env node
// Schema drift gate (vault 06 §1.2, spec 19 D16): the database that `prisma migrate deploy` builds must match
// apps/api/prisma/schema.prisma exactly.
//
//   SCHEMA_DRIFT_DATABASE_URL=<URL of an EMPTY database owned by azid_owner, e.g. azidtalk_shadow> \
//     node scripts/check-schema-drift.mjs
//
// Steps: 1. `prisma migrate deploy` on that database (owner role). 2. `prisma migrate diff --from-config-datasource
// --to-schema prisma/schema.prisma --exit-code`, the same command as the CI drift gate.
//
// Exit codes: 0 = no drift. 2 = drift (Prisma's own code; the reconciling SQL is printed). 1 = setup or a failed step.
//
// The variable is required on purpose. It does NOT fall back to DATABASE_MIGRATE_URL, so a run cannot migrate the dev
// database by accident. The URL and its password are never printed: every output line is scrubbed first.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const URL_VAR = 'SCHEMA_DRIFT_DATABASE_URL';
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'api');

function fail(message, code = 1) {
  process.stderr.write(`schema-drift: ${message}\n`);
  process.exit(code);
}

const url = process.env[URL_VAR];
if (!url) {
  fail(`${URL_VAR} is not set. Point it at an EMPTY database owned by azid_owner (for example azidtalk_shadow).`);
}

// Every form of the secret that could appear in Prisma's output: the whole URL, and the password raw and decoded.
const secrets = [url];
try {
  const parsed = new URL(url);
  secrets.push(parsed.password, decodeURIComponent(parsed.password));
} catch {
  fail(`${URL_VAR} is not a valid database URL`);
}

function scrub(text) {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('***');
  }
  return out;
}

const require = createRequire(path.join(apiDir, 'package.json'));
const primaCli = require.resolve('prisma/build/index.js');

function prisma(args) {
  const res = spawnSync(process.execPath, [primaCli, ...args], {
    cwd: apiDir,
    env: { ...process.env, DATABASE_MIGRATE_URL: url },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) fail(`could not start prisma: ${res.error.message}`);
  return { status: res.status, output: scrub(`${res.stdout ?? ''}${res.stderr ?? ''}`) };
}

const deploy = prisma(['migrate', 'deploy']);
if (deploy.status !== 0) {
  process.stderr.write(deploy.output);
  fail(`migrate deploy failed (exit ${deploy.status})`);
}

const diff = prisma(['migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code']);
if (diff.status === 0) {
  process.stdout.write('schema-drift: migrate deploy succeeded; the migrated database matches schema.prisma (no drift)\n');
  process.exit(0);
}
if (diff.status === 2) {
  process.stdout.write(diff.output);
  fail('DRIFT: the migrations do not reproduce schema.prisma (see the SQL above)', 2);
}
process.stderr.write(diff.output);
fail(`migrate diff failed (exit ${diff.status})`);
