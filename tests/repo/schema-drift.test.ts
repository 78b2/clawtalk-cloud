// Vault 06 §1.2 and spec 19 D16: a database built only by `prisma migrate deploy` must match apps/api/prisma/schema.prisma.
// scripts/check-schema-drift.mjs runs that check. The live check needs a real, empty database owned by azid_owner,
// so it runs only when SCHEMA_DRIFT_DATABASE_URL is set and is skipped (with a message) otherwise.
import { describe, expect, it } from 'vitest';
import { fromRoot, repoFileExists, run } from '../helpers/repo.js';

const SCRIPT = fromRoot('scripts', 'check-schema-drift.mjs');
const URL_VAR = 'SCHEMA_DRIFT_DATABASE_URL';
const liveUrl = process.env[URL_VAR];

if (!liveUrl) {
  console.warn(
    `[schema-drift] live check SKIPPED: set ${URL_VAR} to an empty database owned by azid_owner (e.g. azidtalk_shadow) to run it.`,
  );
}

const live = liveUrl ? it : it.skip;

function runCheck(env: NodeJS.ProcessEnv) {
  return run(process.execPath, [SCRIPT], { env, timeoutMs: 170_000 });
}

describe('schema drift check (scripts/check-schema-drift.mjs)', () => {
  it('the script exists', () => {
    expect(repoFileExists('scripts', 'check-schema-drift.mjs')).toBe(true);
  });

  it(`refuses to run without ${URL_VAR} and names the variable`, async () => {
    const env = { ...process.env };
    delete env[URL_VAR];
    const res = await runCheck(env);
    expect(res.code).toBe(1);
    expect(res.stdout + res.stderr).toContain(URL_VAR);
  });

  it('never echoes the password, even when the database cannot be reached', async () => {
    const secret = 'Zq7DriftProbeOnlyPw';
    const env = { ...process.env, [URL_VAR]: `postgresql://azid_owner:${secret}@127.0.0.1:1/azidtalk_drift_probe` };
    const res = await runCheck(env);
    expect(res.code).not.toBe(0);
    expect(res.stdout + res.stderr).not.toContain(secret);
  }, 170_000);

  live(
    'migrate deploy + migrate diff on the database reports no drift (exit 0)',
    async () => {
      const res = await runCheck({ ...process.env, [URL_VAR]: liveUrl });
      expect(res.stdout + res.stderr).not.toContain(liveUrl ?? '\u0000');
      expect(res.code, res.stdout + res.stderr).toBe(0);
      expect(res.stdout).toContain('no drift');
    },
    170_000,
  );
});
