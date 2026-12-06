// Spec 21 §11.3 Smoke — Kamailio auth/revocation unit (F5 cutoff, Redis ACL, max_expires, revoked-during-call).
// Kamailio unit: infra/kamailio/routes/auth.cfg
// Probe slot: PROBE_IPS.revokeEdge (helpers/probe-ips.ts).
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { compose, describeWithDocker, ensureStackUp } from '../helpers/docker.js';
import { PROBE_IPS } from '../helpers/probe-ips.js';
import { detectComposeMode, restoreService, type ComposeMode } from '../helpers/stack-health.js';
import {
  ephemeral,
  flushBans,
  fsChannelCount,
  kamailioSecret,
  out,
  probe,
  probeInteractive,
  redisApi,
  redisKamailio,
  uniqueSipUser,
  waitNoFsChannels,
  wssTarget,
} from '../helpers/stack.js';

const EDGE = PROBE_IPS.revokeEdge;

type RegResult = { attempts: Array<{ statuses: Array<number | null>; contact: string | null }> };

async function registerWithCred(cred: { user: string; authUser: string; password: string }, expires?: number) {
  const r = await probe<RegResult>(EDGE, {
    cmd: 'register',
    ...wssTarget(),
    attempts: [{ ...cred, expires }],
  });
  return r.attempts[0]!;
}

async function inviteEchoWithCred(cred: { user: string; authUser: string; password: string }) {
  const r = await probe<{ statuses: Array<number | null> }>(EDGE, {
    cmd: 'invite',
    ...wssTarget(),
    ...cred,
    target: '9196',
  });
  return r.statuses;
}

await describeWithDocker('3.1 Smoke: Kamailio auth & revocation (F5, ACL, max_expires)', () => {
  // Mode is read while everything runs: a restore must not flip a base-mode stack to dev (or back).
  let mode: ComposeMode | null = null;

  beforeAll(async () => {
    const up = await ensureStackUp();
    if (up.code !== 0) throw new Error(`stack did not come up: ${up.stderr}`);
    mode = await detectComposeMode();
  });

  afterEach(async () => {
    await flushBans();
  });

  // Safety net for the Redis-stop test: even if its `finally` was skipped (timeout), Redis is back before the next file.
  afterAll(async () => {
    await restoreService('redis', mode);
  }, 420_000);

  it('Redis ACL (D3): `default` user allows PING and GET revoked:x, denies EXISTS, SET, and GET other:x', async () => {
    const ping = await redisKamailio(['PING']);
    expect(ping.code, out(ping)).toBe(0);
    expect(ping.stdout.trim()).toBe('PONG');

    const getRevoked = await redisKamailio(['GET', 'revoked:acl-smoke']);
    expect(getRevoked.code, out(getRevoked)).toBe(0);

    for (const args of [
      ['EXISTS', 'revoked:acl-smoke'],
      ['SET', 'revoked:acl-smoke', '1'],
      ['GET', 'other:acl-smoke'],
    ]) {
      const denied = await redisKamailio(args);
      expect(denied.code, `expected NOPERM for ${args.join(' ')}:\n${out(denied)}`).not.toBe(0);
      expect(out(denied)).toMatch(/NOPERM/i);
    }
  });

  it('F5 cutoff semantics on REGISTER and INVITE: <= cutoff -> 403, > cutoff -> 200, missing -> 200', async () => {
    const user = uniqueSipUser();
    const secret = kamailioSecret();
    const cred = ephemeral(user, secret, 600);
    const credExp = Number(cred.authUser.split(':')[0]);

    try {
      // No key -> 200
      expect((await registerWithCred(cred)).statuses).toEqual([401, 200]);

      // Exact equality (exp == cutoff) -> 403 on both REGISTER and INVITE
      expect((await redisApi(['SET', `revoked:${user}`, String(credExp), 'EX', '120'])).code).toBe(0);
      expect((await registerWithCred(cred)).statuses).toEqual([401, 403]);
      expect(await inviteEchoWithCred(cred)).toEqual([401, 403]);

      // Expiry strictly below cutoff (exp < cutoff) -> 403
      expect((await redisApi(['SET', `revoked:${user}`, String(credExp + 60), 'EX', '120'])).code).toBe(0);
      expect((await registerWithCred(cred)).statuses).toEqual([401, 403]);
      expect(await inviteEchoWithCred(cred)).toEqual([401, 403]);

      // Credential issued AFTER cutoff (exp > cutoff) -> 200
      const fresh = ephemeral(user, secret, 1200);
      expect((await registerWithCred(fresh)).statuses).toEqual([401, 200]);
      expect(await inviteEchoWithCred(fresh)).toEqual([401, 200]);
      await waitNoFsChannels(10_000);
    } finally {
      await redisApi(['DEL', `revoked:${user}`]);
    }
  }, 120_000);

  it('F5 fail-closed: garbage value in revoked:<id> -> 503', async () => {
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret(), 600);
    try {
      // Every non-integer shape fails closed (D3: a garbage value must never read as cutoff 0 through `{s.int}`).
      for (const garbage of ['not-a-timestamp', '-1', '1.5', '17640000000000']) {
        expect((await redisApi(['SET', `revoked:${user}`, garbage, 'EX', '120'])).code).toBe(0);
        expect((await registerWithCred(cred)).statuses, `REGISTER with revoked:${user}=${garbage}`).toEqual([401, 503]);
      }
      expect(await inviteEchoWithCred(cred)).toEqual([401, 503]);
      // Positive control: the same credential, key removed -> 200 (so the 503s above come from the value, not the cred).
      expect((await redisApi(['DEL', `revoked:${user}`])).code).toBe(0);
      expect((await registerWithCred(cred)).statuses).toEqual([401, 200]);
    } finally {
      await redisApi(['DEL', `revoked:${user}`]);
    }
  }, 120_000);

  it('F5 fail-closed: Redis stopped -> 503, Redis restarted -> 200', async () => {
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret(), 600);
    expect((await registerWithCred(cred)).statuses).toEqual([401, 200]);
    try {
      const stop = await compose(['stop', 'redis']);
      expect(stop.code, out(stop)).toBe(0);
      expect((await registerWithCred(cred)).statuses).toEqual([401, 503]);
      expect(await inviteEchoWithCred(cred)).toEqual([401, 503]);
    } finally {
      await restoreService('redis', mode);
    }
    let last: Array<number | null> = [];
    for (let i = 0; i < 10; i++) {
      await flushBans();
      last = (await registerWithCred(cred)).statuses;
      if (last[1] === 200) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    expect(last).toEqual([401, 200]);
  }, 300_000);

  it('Registrar max_expires (D4): REGISTER with Expires: 3600 -> Contact expires <= 300', async () => {
    const cred = ephemeral(uniqueSipUser(), kamailioSecret(), 600);
    const res = await registerWithCred(cred, 3600);
    expect(res.statuses).toEqual([401, 200]);
    const m = /;expires=(\d+)/i.exec(res.contact ?? '');
    expect(m, `Contact missing expires: ${res.contact}`).not.toBeNull();
    const cap = Number(m![1]);
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThanOrEqual(300);

    // Positive control: a request below the cap is honoured (so the cap above is the registrar's, not a parse artefact).
    const low = await registerWithCred(ephemeral(uniqueSipUser(), kamailioSecret(), 600), 120);
    expect(low.statuses).toEqual([401, 200]);
    const lm = /;expires=(\d+)/i.exec(low.contact ?? '');
    expect(lm, `Contact missing expires: ${low.contact}`).not.toBeNull();
    expect(Number(lm![1])).toBeGreaterThan(100);
    expect(Number(lm![1])).toBeLessThanOrEqual(120);
  });

  it('Revoked during live call (F5): 10s later channel stays up & INFO is 200, while new INVITE and re-REGISTER -> 403', async () => {
    await waitNoFsChannels(10_000);
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret(), 600);
    const credExp = Number(cred.authUser.split(':')[0]);

    let caught: unknown;
    try {
      type HoldResult = {
        invite: Array<number | null>;
        info?: { status: number | null; server: string | null };
        newInvite?: Array<number | null>;
        reRegister?: Array<number | null>;
        bye?: { status: number | null };
      };
      const r = await probeInteractive<HoldResult>(
        EDGE,
        { cmd: 'dial-and-hold', ...wssTarget(), ...cred, target: '9196', checkAfterRevoke: true },
        async () => {
          // FreeSWITCH flushes `channels` to SQLite asynchronously (~100-500 ms), so poll briefly right after 200 OK.
          await vi.waitFor(async () => expect(await fsChannelCount()).toBeGreaterThanOrEqual(1), {
            timeout: 5_000,
            interval: 200,
          });
          const set = await redisApi(['SET', `revoked:${user}`, String(credExp + 60), 'EX', '120']);
          expect(set.code, out(set)).toBe(0);
          await new Promise((res) => setTimeout(res, 10_000));
          expect(await fsChannelCount(), 'channel must stay alive while call is active').toBeGreaterThanOrEqual(1);
        },
        150_000,
      );
      const j = JSON.stringify(r);
      expect(r.invite, j).toEqual([401, 200]);
      expect(r.info?.status, j).toBe(200);
      expect(r.info?.server ?? '', j).not.toMatch(/kamailio/i);
      expect(r.newInvite, j).toEqual([401, 403]);
      expect(r.reRegister, j).toEqual([401, 403]);
      expect(r.bye?.status, j).toBe(200);
    } catch (e) {
      caught = e;
      throw e;
    } finally {
      await redisApi(['DEL', `revoked:${user}`]);
      if (caught) await waitNoFsChannels(10_000).catch(() => undefined);
      else await waitNoFsChannels(10_000);
    }
  }, 180_000);
});
