// vitest `stack` project globalSetup: the live ESL test restarts the shared FreeSWITCH container, so it holds the
// same cross-process stack lock as the smoke and E2E suites (tests/helpers/stack-lock.ts), and applies the same
// health gate: all 8 long-running services healthy before the first test and after the last (bringing up any that
// are not with `docker compose up -d --wait`). Returns the teardown.
import { loadStackGuard, loadStackHealth } from '../helpers/stack-helpers.js';

const log = (msg: string): void => {
  process.stderr.write(`[stack-health] ${msg}\n`);
};

export default async function setup(): Promise<() => Promise<void>> {
  const { acquireSuiteLock } = await loadStackGuard();
  const { dockerEngineUp, ensureRequiredServicesHealthy } = await loadStackHealth();
  const lock = await acquireSuiteLock('vitest api stack');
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
