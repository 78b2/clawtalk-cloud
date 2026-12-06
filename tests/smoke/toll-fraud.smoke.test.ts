// Spec 20 §10.3 Smoke — toll-fraud gate (D1) and bans (pike / ipban / authfail, D4).
// Kamailio unit: infra/kamailio/routes/reqinit.cfg
// Probe slots for this file (helpers/probe-ips.ts): tollFraudEdge 10.0.20.99 and tollFraudVoice 10.0.10.99 (both
// named by the spec); tollFraudNoCredEdge (ban counting).
// State restored: the ipban/authfail htables are flushed after every test; the base-only gateway test recreates
// Kamailio with the base file again in `finally`.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { compose, describeWithDocker, ensureStackUp } from '../helpers/docker.js';
import { restoreService } from '../helpers/stack-health.js';
import { fromRoot } from '../helpers/repo.js';
import {
  KAMAILIO_EDGE_IP,
  KAMAILIO_VOICE_IP,
  SIP_DOMAIN,
  WSS_PORT,
  ephemeral,
  flushBans,
  fsApi,
  fsChannelCount,
  hostProbe,
  kamailioDefines,
  kamailioSecret,
  out,
  probe,
  stackMode,
  uniqueSipUser,
  webOrigin,
  wssTarget,
} from '../helpers/stack.js';
import { PROBE_IPS } from '../helpers/probe-ips.js';

const EDGE = PROBE_IPS.tollFraudEdge;
const VOICE = PROBE_IPS.tollFraudVoice;
/** Ban-counting probe (F4): credential-less REGISTERs must not count toward a ban. */
const EDGE_NOCRED = PROBE_IPS.tollFraudNoCredEdge;

interface RegisterResult {
  attempts: Array<{ statuses: Array<number | null>; upgrade?: number | string }>;
}

const udpInvite = (where: typeof EDGE | typeof VOICE, host: string) =>
  probe<{ final: number | null; reason?: string }>(where, {
    cmd: 'udp-sip',
    host,
    port: 5060,
    method: 'INVITE',
    ruri: `sip:+15555550100@${SIP_DOMAIN}`,
    domain: SIP_DOMAIN,
  });

/** Bad-then-valid REGISTER sequence: control, `bad` wrong-password retries, then a valid REGISTER on a new connection. */
function banSequence(user: string, bad: number) {
  const cred = ephemeral(user, kamailioSecret());
  return [
    { ...cred, freshConnection: true },
    { user, authUser: cred.authUser, wrongPasswordRetries: bad, freshConnection: true },
    { ...cred, freshConnection: true, timeoutMs: 3000 },
  ];
}

await describeWithDocker('2 Smoke: toll-fraud gate and bans', () => {
  beforeAll(async () => {
    const up = await ensureStackUp();
    if (up.code !== 0) throw new Error(`stack did not come up: ${out(up)}`);
    await flushBans();
  });

  afterEach(async () => {
    await flushBans();
  });

  // ---------------------------------------------------------------------------------------------------------
  // Toll-fraud gate
  // ---------------------------------------------------------------------------------------------------------

  it('UDP INVITE from `10.0.20.99` -> 403', async () => {
    const r = await udpInvite(EDGE, KAMAILIO_EDGE_IP);
    expect(r.final, JSON.stringify(r)).toBe(403);
  });

  it('UDP INVITE from `10.0.10.99` -> 403', async () => {
    const r = await udpInvite(VOICE, KAMAILIO_VOICE_IP);
    expect(r.final, JSON.stringify(r)).toBe(403);
    expect(await fsChannelCount()).toBe(0);
  });

  it('from the FS IP with a non-`SIP_DOMAIN` R-URI -> 403', async () => {
    // FreeSWITCH itself sends the INVITE from its real socket (10.0.10.11:5060) through Kamailio, so the request is
    // recognised by ds_is_from_list and reaches FROM_FS. SIP 403 maps to the CALL_REJECTED hangup cause.
    const bad = await fsApi(`originate {originate_timeout=8}sofia/internal/1001@evil.example;fs_path=sip:${KAMAILIO_VOICE_IP}:5060 &park`);
    expect(bad).toMatch(/-ERR CALL_REJECTED/);
    // Control: the same path with the right domain but no registration is a 480 (lookup failed), not a 403. This
    // proves FS-originated traffic is taken down FROM_FS rather than the generic toll-fraud 403.
    const control = await fsApi(
      `originate {originate_timeout=8}sofia/internal/${uniqueSipUser()}@${SIP_DOMAIN};fs_path=sip:${KAMAILIO_VOICE_IP}:5060 &park`,
    );
    expect(control).toMatch(/-ERR/);
    expect(control).not.toMatch(/CALL_REJECTED/);
    expect(await fsChannelCount()).toBe(0);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------------------
  // Bans
  // ---------------------------------------------------------------------------------------------------------

  it('`10.0.20.99` sends 6 bad REGISTERs, then a valid one is dropped', async () => {
    const user = uniqueSipUser();
    const r = await probe<RegisterResult>(EDGE, { cmd: 'register', ...wssTarget(), attempts: banSequence(user, 6) });
    const [control, bad, after] = r.attempts;
    expect(control!.statuses, 'control REGISTER before the bad ones').toEqual([401, 200]);
    // The edge answered at least the first bad attempts with 401 (it is live, not already dropping).
    expect(bad!.statuses.slice(0, 4)).toEqual([401, 401, 401, 401]);
    expect(after!.statuses[0], `valid REGISTER after the ban was answered: ${JSON.stringify(after)}`).toBeNull();
    // Restoring state un-bans the IP (and proves the ban, not something else, dropped it).
    await flushBans();
    const again = await probe<RegisterResult>(EDGE, {
      cmd: 'register',
      ...wssTarget(),
      attempts: [{ ...ephemeral(user, kamailioSecret()) }],
    });
    expect(again.attempts[0]!.statuses).toEqual([401, 200]);
  }, 120_000);

  it('`10.0.20.94` sends 10 REGISTERs without credentials (each challenged 401), then a valid one -> 200 (not dropped)', async () => {
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret());
    const unauth = Array.from({ length: 10 }, () => ({ user, freshConnection: true }));
    try {
      const r = await probe<RegisterResult>(EDGE_NOCRED, {
        cmd: 'register',
        ...wssTarget(),
        attempts: [...unauth, { ...cred, freshConnection: true, timeoutMs: 3000 }],
      });
      const statuses = r.attempts.map((a) => a.statuses);
      expect(statuses.slice(0, 10), JSON.stringify(statuses)).toEqual(Array.from({ length: 10 }, () => [401]));
      expect(statuses[10], 'valid REGISTER after 10 credential-less challenges').toEqual([401, 200]);
    } finally {
      await flushBans();
    }
  }, 120_000);

  it('dev: through the published 7443, 50 bad REGISTERs followed by a valid one -> 200 (gateway exemption)', async (ctx) => {
    if ((await stackMode()) !== 'dev') {
      console.warn('[smoke] SKIP gateway-exemption test: base compose (7443 not published). It runs in dev mode only.');
      ctx.skip();
      return;
    }
    expect(await kamailioDefines(), 'kamailio must run with -A DEV_NAT_EXEMPT in dev').toMatch(/DEV_NAT_EXEMPT/);
    const user = uniqueSipUser();
    const r = await hostProbe<RegisterResult>({
      cmd: 'register',
      host: '127.0.0.1',
      port: WSS_PORT,
      origin: webOrigin(),
      domain: SIP_DOMAIN,
      servername: 'localhost',
      attempts: banSequence(user, 50),
    });
    const [control, bad, after] = r.attempts;
    expect(control!.statuses).toEqual([401, 200]);
    expect(
      bad!.statuses.every((s) => s === 401),
      `bad attempts: ${JSON.stringify(bad!.statuses)}`,
    ).toBe(true);
    expect(bad!.statuses).toHaveLength(51);
    expect(after!.statuses).toEqual([401, 200]);
  }, 180_000);

  it('base only: the gateway IP **is** banned', async (ctx) => {
    if ((await stackMode()) !== 'base') {
      console.warn('[smoke] SKIP gateway-ban test: dev overlay loaded. Run with COMPOSE_FILE=compose.yaml (as CI does).');
      ctx.skip();
      return;
    }
    expect(await kamailioDefines(), 'the base file must not define DEV_NAT_EXEMPT').not.toMatch(/DEV_NAT_EXEMPT/);
    // Temporarily publish 7443 WITHOUT the dev exemption so host traffic arrives from the edge gateway.
    const dir = mkdtempSync(path.join(os.tmpdir(), 'azid-gw-ban-'));
    const override = path.join(dir, 'gw-publish.yaml');
    writeFileSync(override, `services:\n  kamailio:\n    ports: ['127.0.0.1:${WSS_PORT}:${WSS_PORT}/tcp']\n`);
    const base = ['-f', fromRoot('compose.yaml')];
    try {
      const user = uniqueSipUser();
      // Docker Desktop forwards a published port to a random container IP across edge (10.0.20.10) and voice
      // (10.0.10.10); base Kamailio only binds TLS 7443 on edge, so retry recreate if the forwarder picked voice.
      for (let attempt = 0; attempt < 8; attempt++) {
        const up = await compose(
          [...base, '-f', override, 'up', '-d', '--no-deps', ...(attempt > 0 ? ['--force-recreate'] : []), '--wait', 'kamailio'],
          { timeoutMs: 300_000 },
        );
        expect(up.code, out(up)).toBe(0);
        const reach = await hostProbe<RegisterResult>({
          cmd: 'register',
          host: '127.0.0.1',
          port: WSS_PORT,
          origin: webOrigin(),
          domain: SIP_DOMAIN,
          servername: 'localhost',
          attempts: [{ user, freshConnection: true }],
        });
        if (reach.attempts[0]?.upgrade === undefined) break;
        if (attempt === 7) {
          throw new Error(`published WSS never landed on edge IP ${KAMAILIO_EDGE_IP}: ${JSON.stringify(reach.attempts[0])}`);
        }
      }
      await flushBans();
      const r = await hostProbe<RegisterResult>({
        cmd: 'register',
        host: '127.0.0.1',
        port: WSS_PORT,
        origin: webOrigin(),
        domain: SIP_DOMAIN,
        servername: 'localhost',
        attempts: banSequence(user, 6),
      });
      const [control, , after] = r.attempts;
      expect(control!.statuses).toEqual([401, 200]);
      expect(after!.statuses[0], 'gateway was not banned in the base file').toBeNull();
    } finally {
      await flushBans().catch(() => undefined);
      await restoreService('kamailio', 'base');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
});
