// vitest `int` project globalSetup: every int file truncates and reseeds the ONE shared `azidtalk_test` database,
// clears fixture keys in the shared dev Redis and (bootstrap.int.test.ts) grants roles to `azid_app` as the
// superuser. Two overlapping runs (two builders, or int next to smoke/E2E) therefore deadlock in resetDb, collide
// on `tenants_slug_key`, see each other's rows vanish, or leave a probe role granted. So the int run holds the same
// cross-process stack lock as smoke, E2E and the API stack project (tests/helpers/stack-lock.ts). Re-entrant: a
// run started by a lock holder with AZID_STACK_LOCK_TOKEN set gets a no-op handle.
//
// No compose health gate here (unlike smoke/stack): CI runs this project with only postgres + redis up.
//
// Under the lock, before the first file and after the last: sweep stray L6 probe roles (test/helpers/l6-probe-roles.ts).
import { loadStackGuard } from '../helpers/stack-helpers.js';
import { hasTestDb } from '../helpers/env.js';
import { sweepL6ProbeRoles } from '../helpers/l6-probe-roles.js';

const log = (msg: string): void => {
  process.stderr.write(`[int-setup] ${msg}\n`);
};

async function sweep(when: string): Promise<void> {
  if (!hasTestDb) return;
  try {
    const { roles, memberships } = await sweepL6ProbeRoles();
    if (roles.length > 0 || memberships.length > 0) {
      log(`${when}: removed stray L6 probe state: roles [${roles.join(', ')}], azid_app memberships [${memberships.join(', ')}]`);
    }
  } catch (e) {
    // Docker/psql unreachable: the DB suites skip or fail on their own; bootstrap's own `finally` still cleans up.
    log(`${when}: L6 probe-role sweep failed (continuing): ${e instanceof Error ? e.message : String(e)}`);
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  const { acquireSuiteLock } = await loadStackGuard();
  const lock = await acquireSuiteLock('vitest api int');
  try {
    await sweep('startup');
  } catch (e) {
    lock.release();
    throw e;
  }
  return async () => {
    try {
      await sweep('teardown');
    } finally {
      lock.release();
    }
  };
}
