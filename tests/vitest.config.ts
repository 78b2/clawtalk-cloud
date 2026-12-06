import { defineConfig } from 'vitest/config';

// Two projects:
//   unit  -> tests/repo/**   (no Docker; reads repo files, runs git/node)
//   smoke -> tests/smoke/**  (needs a reachable Docker engine; skips otherwise, fails in CI)
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['repo/**/*.test.ts'],
          environment: 'node',
          testTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'smoke',
          include: ['smoke/**/*.smoke.test.ts'],
          environment: 'node',
          // The stack (incl. FreeSWITCH) can take minutes to become healthy.
          testTimeout: 120_000,
          hookTimeout: 900_000,
          // Files share one stack (probe IPs from helpers/probe-ips.ts, kamailio/redis recreated): one at a time.
          fileParallelism: false,
          // Cross-process lock: a second overlapping smoke/E2E run waits here instead of breaking this one.
          globalSetup: ['./helpers/smoke-global-setup.ts'],
        },
      },
    ],
  },
});
