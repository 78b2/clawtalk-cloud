// vitest `smoke` project globalSetup: hold the cross-process stack lock for the whole run (see stack-lock.ts), and
// gate on stack health. The returned function is the teardown; the lock's exit/signal handlers cover failures and
// Ctrl+C, and a hard kill leaves a stale lock the next run removes.
//
// Health gate (spec 21 WP9 robustness rule): after taking the lock, all 8 long-running services must be running and
// healthy; any that are not are brought up with `docker compose up -d --wait`. Teardown does the same, so a test that
// was killed between stopping a service and its `finally` cannot leave the stack broken for the next suite.
import { acquireSuiteLock } from './stack-guard.js';
import { dockerEngineUp, ensureRequiredServicesHealthy } from './stack-health.js';

const log = (msg: string): void => {
  process.stderr.write(`[stack-health] ${msg}\n`);
};

export default async function setup(): Promise<() => Promise<void>> {
  const lock = await acquireSuiteLock('vitest smoke');
  try {
    if (await dockerEngineUp()) await ensureRequiredServicesHealthy(log);
  } catch (e) {
    lock.release();
    throw e;
  }
  return async () => {
    try {
      if (await dockerEngineUp()) await ensureRequiredServicesHealthy((m) => log(`teardown: ${m}`));
    } catch (e) {
      log(`teardown restore failed: ${String(e)}`);
    } finally {
      lock.release();
    }
  };
}
