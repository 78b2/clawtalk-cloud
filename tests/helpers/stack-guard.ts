// Suite-level wiring of the stack lock: acquire, then reap probe containers a killed run left behind (they keep their
// fixed `--ip` and would fail the next probe with "Address already in use"). Reaping is only safe while holding the
// lock: no other run can own a live probe then.
import { spawnSync } from 'node:child_process';
import { PROBE_LABEL, PROBE_NAME_PREFIX } from './probe-ips.js';
import { acquireStackLock, releaseLockFile, type StackLockHandle } from './stack-lock.js';

const log = (msg: string): void => {
  process.stderr.write(`[stack-lock] ${msg}\n`);
};

function docker(args: string[]): { ok: boolean; stdout: string } {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  return { ok: r.status === 0, stdout: r.stdout ?? '' };
}

/** Force-removes leftover probe containers (by label, and by name prefix for pre-label runs). Returns their ids. */
export function reapLeftoverProbes(): string[] {
  const ids = new Set<string>();
  for (const filter of [`label=${PROBE_LABEL}`, `name=^${PROBE_NAME_PREFIX}`]) {
    const r = docker(['ps', '-aq', '--filter', filter]);
    if (!r.ok) return []; // Docker unreachable: the suites skip (or fail in CI) on their own.
    for (const id of r.stdout.split(/\s+/).filter(Boolean)) ids.add(id);
  }
  if (ids.size > 0) {
    docker(['rm', '-f', ...ids]);
    log(`removed ${ids.size} leftover probe container(s) from an earlier run: ${[...ids].join(' ')}`);
  }
  return [...ids];
}

export async function acquireSuiteLock(label: string): Promise<StackLockHandle> {
  const handle = await acquireStackLock({ label });
  try {
    reapLeftoverProbes();
  } catch (e) {
    log(`probe reaping failed (continuing): ${String(e)}`);
  }
  return handle;
}

/** Env var through which Playwright's globalSetup hands its own (non-inherited) token to globalTeardown. */
export const SUITE_TOKEN_ENV = 'AZID_STACK_LOCK_SUITE_TOKEN';

export function releaseByToken(path: string, token: string): boolean {
  return releaseLockFile(path, token);
}
