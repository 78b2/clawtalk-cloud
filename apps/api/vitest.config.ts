import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC (not Vite's default transformer) so Nest decorator metadata is emitted (spec 19 §6).
export default defineConfig({
  plugins: [
    swc.vite({
      jsc: {
        target: 'es2022',
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
      },
    }),
  ],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        extends: true,
        test: {
          name: 'int',
          include: ['test/int/**/*.test.ts'],
          environment: 'node',
          // One shared azidtalk_test database, truncated between tests: run files one at a time.
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 320_000,
          // ...and across processes: hold the cross-process stack lock (tests/helpers/stack-lock.ts) for the whole
          // run, like smoke/E2E/stack, and sweep stray L6 probe roles under it.
          globalSetup: ['./test/int/global-setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'stack',
          include: ['test/stack/**/*.stack.test.ts'],
          environment: 'node',
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 320_000,
          // Restarts the shared FreeSWITCH container: hold the cross-process stack lock (tests/helpers/stack-lock.ts).
          globalSetup: ['./test/stack/global-setup.ts'],
        },
      },
    ],
  },
});
