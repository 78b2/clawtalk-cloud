// Spec 20 §8 fixture tenants and the dev seed. Test infrastructure only.
//
// CONTRACT (QA, Sprint 2) for WP5's `apps/api/prisma/seed-dev.ts`:
// - Run as `pnpm --filter @azidtalk/api db:seed:dev` (script `db:seed:dev` in apps/api/package.json).
// - Connects with DATABASE_MIGRATE_URL (the owner role) and writes every row inside withTenant / set_config.
// - Refuses to run (non-zero exit, nothing written) when NODE_ENV=production.
// - Creates exactly the §8 fixtures below with fixed tenant ids; idempotent (a second run changes nothing).
import { execFile } from 'node:child_process';
import { apiRoot } from './env.js';

export const FIXTURES = {
  devtest: { id: '00000000-0000-4000-8000-00000000d001', extensions: ['1001', '1002'] },
  devother: { id: '00000000-0000-4000-8000-00000000d002', extensions: ['1001', '1002'] },
} as const;

export interface SeedRun {
  code: number;
  output: string;
}

/** Runs the dev seed against the given owner URL (the test DB in these tests). */
export function runDevSeed(migrateUrl: string, extraEnv: Record<string, string> = {}): Promise<SeedRun> {
  const win = process.platform === 'win32';
  const keep = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  Object.assign(env, { NODE_ENV: 'development', DATABASE_MIGRATE_URL: migrateUrl, ...extraEnv });
  const runCmd = (file: string, args: string[]) =>
    new Promise<SeedRun>((resolve) => {
      execFile(
        file,
        args,
        { cwd: apiRoot, env, shell: win, timeout: 180_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, output: `${stdout}\n${stderr}` }),
      );
    });
  return runCmd(win ? 'pnpm.cmd' : 'pnpm', ['run', 'db:seed:dev']).then((res) =>
    res.code !== 0 && /not recognized|command not found|ENOENT/i.test(res.output)
      ? runCmd(win ? 'npm.cmd' : 'npm', ['run', 'db:seed:dev'])
      : res,
  );
}
