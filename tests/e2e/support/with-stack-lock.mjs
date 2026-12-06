#!/usr/bin/env node
// `pnpm test:e2e` entry point: take the cross-process stack lock (tests/helpers/stack-lock.ts), then run
// `playwright <args>` as a child and release the lock when it exits.
//
// Why a wrapper and not only globalSetup: Playwright starts its webServers (API x3, web dev/prod, db:seed:dev)
// BEFORE globalSetup, and with reuseExistingServer a second run would attach to the first run's servers. The lock
// must therefore be held before Playwright starts. The child inherits AZID_STACK_LOCK_TOKEN, so globalSetup's
// acquire is re-entrant (a no-op) under the wrapper and a real acquire when Playwright is started directly.
//
// Node loads the .ts helper through built-in type stripping (Node >= 26, see .nvmrc).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireStackLock, TOKEN_ENV } from '../../helpers/stack-lock.ts';
import { redactTracesInDir } from './redact-traces.mjs';

const require = createRequire(import.meta.url);
const cli = require.resolve('@playwright/test/cli');
const tracesOutputDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.output');

const lock = await acquireStackLock({ label: 'playwright e2e (wrapper)', exitHandlers: false });
const child = spawn(process.execPath, [cli, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, [TOKEN_ENV]: lock.token },
});

// Ctrl+C reaches Playwright directly (same console / process group): stay alive until it has shut its webServers
// down, then release in the 'exit' handler below. SIGTERM/SIGHUP aimed at the wrapper alone are forwarded on POSIX;
// on Windows child.kill() would be a hard TerminateProcess, so there the child is left to its own console signal.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  if (sig === 'SIGBREAK' && process.platform !== 'win32') continue;
  process.on(sig, () => {
    if (sig !== 'SIGINT' && process.platform !== 'win32' && child.exitCode === null) child.kill(sig);
  });
}
process.on('exit', () => lock.release());

child.on('error', (e) => {
  process.stderr.write(`with-stack-lock: failed to start playwright: ${e.message}\n`);
  lock.release();
  process.exit(1);
});
child.on('exit', async (code, signal) => {
  await redactTracesInDir(tracesOutputDir).catch((e) => {
    process.stderr.write(`with-stack-lock: trace redaction failed: ${e instanceof Error ? e.message : String(e)}\n`);
  });
  lock.release();
  process.exit(code ?? (signal ? 1 : 0));
});
