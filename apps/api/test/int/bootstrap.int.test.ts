// Spec 19 §8 1.4 bootstrap.int.test.ts (I) — black-box: `node dist/main.js` with a controlled env.
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { ensureApiBuilt, freePort, runApiToExit, startApi } from '../helpers/api-process.js';
import { TEST_DATABASE_MIGRATE_URL, TEST_JWT_SECRET, apiTestEnv, describeDb } from '../helpers/env.js';
import {
  L6_PROBE_PREFIX,
  L6_PROBE_RE,
  azidAppMemberships,
  guardL6ProbeOnExit,
  leftoverL6ProbeRoles,
  superuserSql,
  sweepL6ProbeRoles,
} from '../helpers/l6-probe-roles.js';

beforeAll(async () => {
  await ensureApiBuilt();
}, 320_000);

describe('1.4 bootstrap — config (no database needed)', () => {
  it('exits non-zero within 5 s when `DATABASE_URL` is missing', async () => {
    const env = apiTestEnv({ DATABASE_URL: undefined, PORT: String(await freePort()) });
    const res = await runApiToExit(env, 5_000);
    expect(res.timedOut, `still running after 5 s:\n${res.output}`).toBe(false);
    expect(res.code, res.output).not.toBe(0);
    expect(res.code).not.toBeNull();
    expect(res.elapsedMs).toBeLessThan(5_000);
    // Lists the key, never a value.
    expect(res.output).toContain('DATABASE_URL');
    expect(res.output).not.toContain(TEST_JWT_SECRET);
  });
});

describeDb('1.4 bootstrap — DB role check', () => {
  it('starts with the `azid_app` URL (control)', async () => {
    const api = await startApi(apiTestEnv());
    try {
      expect(api.child.exitCode).toBeNull();
    } finally {
      await api.stop();
    }
  });

  it('refuses to start when `DATABASE_URL` uses `azid_owner`', async () => {
    expect(new URL(TEST_DATABASE_MIGRATE_URL).username).toBe('azid_owner');
    const env = apiTestEnv({ DATABASE_URL: TEST_DATABASE_MIGRATE_URL, PORT: String(await freePort()) });
    const res = await runApiToExit(env, 20_000);
    expect(res.timedOut, `owner URL accepted — API kept running:\n${res.output}`).toBe(false);
    expect(res.code, res.output).not.toBe(0);
    // The owner password must not be echoed in the refusal.
    const ownerPw = decodeURIComponent(new URL(TEST_DATABASE_MIGRATE_URL).password);
    if (ownerPw) expect(res.output).not.toContain(ownerPw);
  });

  // L6: NOINHERIT does not stop `SET ROLE` to a granted role, so ANY membership must be refused.
  // Granting needs the postgres superuser (azid_owner has no ADMIN OPTION / CREATEROLE), via `docker compose exec`.
  const cases: Array<[string, string]> = [
    ['an unprivileged NOLOGIN role (proves the rule is "any membership")', 'unprivileged'],
    ['`azid_owner`', 'owner'],
  ];
  for (const [label, kind] of cases) {
    it(`L6: refuses to start when \`azid_app\` is a member of ${label}`, async () => {
      const probeRole = `${L6_PROBE_PREFIX}${randomBytes(4).toString('hex')}`;
      expect(probeRole).toMatch(L6_PROBE_RE);
      const granted = kind === 'owner' ? 'azid_owner' : probeRole;
      // Interruption: a worker that is process.exit()ed skips `finally`; this sweeps synchronously on exit. A hard
      // kill is caught by the int globalSetup/teardown sweep (test/int/global-setup.ts).
      const unguard = guardL6ProbeOnExit();
      try {
        if (kind !== 'owner') await superuserSql(`CREATE ROLE ${probeRole} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
        await superuserSql(`GRANT ${granted} TO azid_app`);
        const env = apiTestEnv({ PORT: String(await freePort()) });
        const res = await runApiToExit(env, 20_000);
        expect(res.timedOut, `membership in ${granted} accepted — API kept running:\n${res.output}`).toBe(false);
        expect(res.code, res.output).not.toBe(0);
        expect(res.output).toMatch(/member/i);
        expect(res.output).toContain(granted);
        const appPw = decodeURIComponent(new URL(env.DATABASE_URL!).password);
        if (appPw) expect(res.output).not.toContain(appPw);
      } finally {
        // Always both steps, each independent of the other's failure, then the full sweep as a backstop.
        await superuserSql(`REVOKE ${granted} FROM azid_app`).catch(() => undefined);
        if (kind !== 'owner') await superuserSql(`DROP ROLE IF EXISTS ${probeRole}`).catch(() => undefined);
        await sweepL6ProbeRoles().catch(() => undefined);
        unguard();
        expect(await azidAppMemberships(), 'cleanup failed: azid_app still has a membership').toEqual([]);
        expect(await leftoverL6ProbeRoles(), 'cleanup failed: an L6 probe role still exists').toEqual([]);
      }
    });
  }

  // The int globalSetup sweep (test/int/global-setup.ts) relies on this: a probe left by a killed run (granted to
  // azid_app, plus a bare one) is fully removed, and a clean cluster is left untouched.
  it('L6 sweep: removes a stray probe role granted to `azid_app` and a stray ungranted one', async () => {
    const granted = `${L6_PROBE_PREFIX}${randomBytes(4).toString('hex')}`;
    const bare = `${L6_PROBE_PREFIX}${randomBytes(4).toString('hex')}`;
    const unguard = guardL6ProbeOnExit();
    try {
      await superuserSql(`CREATE ROLE ${granted} NOLOGIN`);
      await superuserSql(`CREATE ROLE ${bare} NOLOGIN`);
      await superuserSql(`GRANT ${granted} TO azid_app`);
      // Positive control: the stray state is really there.
      expect(await azidAppMemberships()).toContain(granted);
      expect(await leftoverL6ProbeRoles()).toEqual(expect.arrayContaining([granted, bare]));

      const found = await sweepL6ProbeRoles();
      expect(found.roles).toEqual(expect.arrayContaining([granted, bare]));
      expect(found.memberships).toContain(granted);
      expect(await azidAppMemberships()).toEqual([]);
      expect(await leftoverL6ProbeRoles()).toEqual([]);
      // Idempotent on a clean cluster.
      expect(await sweepL6ProbeRoles()).toEqual({ roles: [], memberships: [] });
    } finally {
      await sweepL6ProbeRoles().catch(() => undefined);
      unguard();
    }
  });
});
