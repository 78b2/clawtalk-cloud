// Playwright globalSetup. The webServers (API x3, web dev, web prod) are already up when this runs; the
// stack check and `db:seed:dev` ran in the API webServer command (prepare-stack.mjs). Here we take the
// cross-process stack lock, re-assert the stack is still healthy and leave no stale calls behind from an
// earlier, aborted run.
//
// Lock: `pnpm test:e2e` runs Playwright under e2e/support/with-stack-lock.mjs, which takes the lock BEFORE the
// webServers start and passes its token down (AZID_STACK_LOCK_TOKEN), so this acquire is re-entrant. When
// Playwright is started directly, the lock is taken here; globalTeardown releases it.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireSuiteLock, SUITE_TOKEN_ENV } from '../../helpers/stack-guard.js';
import { expectNoLeftovers } from './stack.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export default async function globalSetup(): Promise<void> {
  const lock = await acquireSuiteLock('playwright e2e');
  if (!lock.reentrant) process.env[SUITE_TOKEN_ENV] = `${lock.path}|${lock.token}`;
  try {
    if (!lock.reentrant && lock.waitedMs > 0) {
      // Started without the wrapper and another run held the stack while our webServers came up: with
      // reuseExistingServer they may have been that run's servers, which are gone now.
      throw new Error(
        'another stack test run was active while Playwright started its webServers. Run E2E via `pnpm test:e2e` ' +
          '(takes the lock before the webServers start), or rerun now that the stack is free.',
      );
    }
    const r = spawnSync(process.execPath, [path.join(here, 'prepare-stack.mjs'), '--check-only'], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('stack is not healthy (see prepare-stack output above)');
  } catch (e) {
    lock.release();
    throw e;
  }
  try {
    await expectNoLeftovers(10_000);
  } catch (e) {
    // Not fatal here: each scenario asserts its own clean end state. Log so a dirty start is visible.
    console.warn(`[e2e global-setup] stack not idle before the run: ${String(e)}`);
  }
}
