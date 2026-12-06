// Spec 20 §10.2 start task: runs `tsc` over tenant-id.types.test.ts so its `@ts-expect-error` and `expectTypeOf`
// assertions actually gate the suite (Vitest's SWC transform strips types without checking them).
import { execFile } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { apiRoot } from '../helpers/env.js';

function tsc(project: string): Promise<{ code: number; output: string }> {
  const bin = path.join(apiRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [bin, '-p', project, '--pretty', 'false'],
      { cwd: apiRoot, timeout: 180_000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, output: `${stdout}${stderr}` }),
    );
  });
}

describe('2 TenantId brand (tsc)', () => {
  it('tenant-id.types.test.ts type-checks: raw strings are rejected, parsed ids accepted', async () => {
    const res = await tsc(path.join(apiRoot, 'test', 'tsconfig.types.json'));
    expect(res.output.trim(), 'tsc errors').toBe('');
    expect(res.code).toBe(0);
  }, 200_000);
});
