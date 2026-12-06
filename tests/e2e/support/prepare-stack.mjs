#!/usr/bin/env node
// E2E pre-flight (spec 20 §10.4 "Global setup"). Runs as the first step of the API webServer command,
// because Playwright starts webServers before globalSetup and the API needs a healthy stack:
//   1. every compose service is running and healthy (it does NOT start the stack: `pnpm infra:up` / CI does);
//   2. `pnpm --filter @azidtalk/api db:seed:dev` (fixture tenants devtest/devother, spec 20 §8).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const EXPECTED = ['postgres', 'redis', 'clickhouse', 'garage', 'kamailio', 'rtpengine', 'coturn', 'freeswitch'];

function fail(msg) {
  process.stderr.write(`e2e prepare-stack: ${msg}\n`);
  process.exit(1);
}

const ps = spawnSync('docker', ['compose', 'ps', '--all', '--format', 'json'], { cwd: root, encoding: 'utf8' });
if (ps.status !== 0) fail(`docker compose ps failed: ${ps.stderr.trim()}. Start Docker and run \`pnpm infra:up\`.`);
const rows = ps.stdout
  .split(/\r?\n/)
  .filter((l) => l.trim())
  .flatMap((l) => {
    const v = JSON.parse(l);
    return Array.isArray(v) ? v : [v];
  });
const bad = EXPECTED.filter((svc) => {
  const r = rows.find((x) => x.Service === svc);
  return !r || r.State !== 'running' || (r.Health && r.Health !== 'healthy');
});
if (bad.length) fail(`services not running+healthy: ${bad.join(', ')}. Run \`pnpm infra:up\` (or \`docker compose up -d --wait\`).`);
process.stdout.write('e2e prepare-stack: all 8 services healthy\n');
if (process.argv.includes('--check-only')) process.exit(0);

const apiPkg = JSON.parse(readFileSync(path.join(root, 'apps', 'api', 'package.json'), 'utf8'));
if (!apiPkg.scripts?.['db:seed:dev']) {
  // Red phase only: WP5 has not added the seed yet. The scenarios still fail on the issuer check.
  process.stderr.write('e2e prepare-stack: WARNING apps/api has no `db:seed:dev` script yet (WP5, spec 20 §8); skipping seed\n');
} else {
  const seed = spawnSync('pnpm', ['--filter', '@azidtalk/api', 'db:seed:dev'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (seed.status !== 0) fail(`db:seed:dev failed (exit ${seed.status})`);
}
