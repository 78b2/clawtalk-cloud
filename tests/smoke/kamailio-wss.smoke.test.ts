// Spec 20 §10.3 Smoke — TLS and the WebSocket upgrade, REGISTER over WSS, WSS INVITE without auth, tenant isolation.
// Kamailio units: infra/kamailio/routes/auth.cfg, routes/routing.cfg, routes/dialog.cfg, routes/media.cfg, routes/ws.cfg
// Probe slots for this file (helpers/probe-ips.ts): wssEdge (WSS to Kamailio 7443 from inside the stack) and
// wssSinkVoice (UDP sink for the F2b foreign-next-hop check).
// State restored by this file: auth-failure/ban htables (after every test), revocation keys, Redis (restarted if
// stopped), and the Kamailio container (recreated without KAMAILIO_AUTH_SECRET_PREV after the rotation test).
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { compose, describeWithDocker, ensureStackUp, exec, publishedPorts } from '../helpers/docker.js';
import {
  FS_VOICE_IP,
  KAMAILIO_EDGE_IP,
  WSS_PORT,
  ephemeral,
  flushBans,
  fsChannelCount,
  kamailioSecret,
  kamcmd,
  out,
  probe,
  redisApi,
  stackMode,
  uniqueSipUser,
  waitNoFsChannels,
  webOrigin,
  wssTarget,
  type Cred,
} from '../helpers/stack.js';
import { PROBE_IPS } from '../helpers/probe-ips.js';
import { detectComposeMode, restoreService, type ComposeMode } from '../helpers/stack-health.js';

const EDGE = PROBE_IPS.wssEdge;

interface TlsResult {
  version: string;
  ok: boolean;
  tcpConnected: boolean;
  error?: string;
  protocol?: string;
}
interface WsResult {
  tcpConnected: boolean;
  status: number | null;
  headers?: Record<string, string>;
  error?: string;
}
interface RegisterResult {
  attempts: Array<{ statuses: Array<number | null>; reason: string | null; upgrade?: unknown }>;
}

/** An extra digest credential header on the authorized REGISTER (sip-probe.mjs `extraCredentials`). */
interface ExtraCredential {
  header: 'Authorization' | 'Proxy-Authorization';
  username: string;
  password: string;
  /** Put it ahead of the real Authorization (it becomes the FIRST Authorization). */
  before?: boolean;
}

const register = (
  attempts: Array<
    Partial<Cred> & {
      user: string;
      toUser?: string;
      wrongPasswordRetries?: number;
      freshConnection?: boolean;
      extraCredentials?: ExtraCredential[];
    }
  >,
) => probe<RegisterResult>(EDGE, { cmd: 'register', ...wssTarget(), attempts });

async function registerOne(cred: Partial<Cred> & { user: string }): Promise<Array<number | null>> {
  const r = await register([cred]);
  return r.attempts[0]!.statuses;
}

/** Compose args that recreate a service in the same mode the stack runs in. */
async function recreate(service: string, env: NodeJS.ProcessEnv): Promise<void> {
  const files = (await stackMode()) === 'base' && !process.env.COMPOSE_FILE ? ['-f', 'compose.yaml'] : [];
  const r = await compose([...files, 'up', '-d', '--force-recreate', '--no-deps', '--wait', service], { env, timeoutMs: 300_000 });
  if (r.code !== 0) throw new Error(`recreate ${service} failed: ${out(r)}`);
}

await describeWithDocker('2 Smoke: Kamailio WSS edge', () => {
  // Read while everything runs, so a restore keeps the stack in its mode (base never gains dev publishes).
  let mode: ComposeMode | null = null;

  beforeAll(async () => {
    const up = await ensureStackUp();
    if (up.code !== 0) throw new Error(`stack did not come up: ${out(up)}`);
    mode = await detectComposeMode();
    await flushBans();
  });

  // Safety net: Redis (stopped by one test) and Kamailio (recreated by another) are up and healthy before the next file.
  afterAll(async () => {
    await restoreService('redis', mode);
    await restoreService('kamailio', mode);
  }, 840_000);

  afterEach(async () => {
    await flushBans();
  });

  // ---------------------------------------------------------------------------------------------------------
  // TLS and the WebSocket upgrade
  // ---------------------------------------------------------------------------------------------------------

  it('TLS 1.2 and 1.3 on 7443 succeed. TLS 1.0 and 1.1 fail.', async () => {
    const check = (results: Record<string, TlsResult>, where: string) => {
      for (const v of ['TLSv1.2', 'TLSv1.3']) {
        expect(results[v]!.ok, `${where} ${v}: ${results[v]!.error}`).toBe(true);
        expect(results[v]!.protocol).toBe(v);
      }
      for (const v of ['TLSv1', 'TLSv1.1']) {
        expect(results[v]!.ok, `${where} ${v} was accepted`).toBe(false);
        // The SERVER refused it: TCP was up, and the client itself was able to offer the version.
        expect(results[v]!.tcpConnected, `${where} ${v}: port not reachable (${results[v]!.error})`).toBe(true);
        expect(results[v]!.error ?? '', `${where} ${v}`).not.toMatch(/NO_PROTOCOLS_AVAILABLE|no protocols available/i);
      }
    };
    const inside = await probe<{ results: Record<string, TlsResult> }>(EDGE, {
      cmd: 'tls-versions',
      host: KAMAILIO_EDGE_IP,
      port: WSS_PORT,
    });
    check(inside.results, `${KAMAILIO_EDGE_IP}:${WSS_PORT}`);
    // Dev mode: the published 127.0.0.1:7443 too (base file publishes nothing).
    if ('7443/tcp' in (await publishedPorts('kamailio'))) {
      const { hostProbe } = await import('../helpers/stack.js');
      const host = await hostProbe<{ results: Record<string, TlsResult> }>({ cmd: 'tls-versions', host: '127.0.0.1', port: WSS_PORT });
      check(host.results, '127.0.0.1:7443');
    }
  });

  it('WS upgrade with `Origin: WEB_ORIGIN` returns 101 (`sip`)', async () => {
    const r = await probe<WsResult>(EDGE, { cmd: 'ws-upgrade', host: KAMAILIO_EDGE_IP, port: WSS_PORT, origin: webOrigin() });
    expect(r.status, JSON.stringify(r)).toBe(101);
    expect(r.headers?.['sec-websocket-protocol']).toBe('sip');
  });

  it('WS upgrade with `Origin: https://evil.example` returns 403, and with no Origin also 403', async () => {
    for (const origin of ['https://evil.example', `${webOrigin()}.evil.example`, webOrigin().replace('http', 'https'), null]) {
      const r = await probe<WsResult>(EDGE, { cmd: 'ws-upgrade', host: KAMAILIO_EDGE_IP, port: WSS_PORT, origin });
      expect(r.tcpConnected, `origin ${origin}: TLS not reachable (${r.error})`).toBe(true);
      expect(r.status, `origin ${origin}: ${JSON.stringify(r)}`).toBe(403);
    }
  });

  it('`ws://` to 7443 fails', async () => {
    const r = await probe<WsResult>(EDGE, {
      cmd: 'ws-upgrade',
      host: KAMAILIO_EDGE_IP,
      port: WSS_PORT,
      origin: webOrigin(),
      useTls: false,
    });
    expect(r.tcpConnected, `7443 not reachable at all (${r.error}) — the check would be vacuous`).toBe(true);
    expect(r.status).not.toBe(101);
  });

  // ---------------------------------------------------------------------------------------------------------
  // REGISTER over WSS
  // ---------------------------------------------------------------------------------------------------------

  it('REGISTER: valid -> 200', async () => {
    const user = uniqueSipUser();
    expect(await registerOne(ephemeral(user, kamailioSecret()))).toEqual([401, 200]);
  });

  it('REGISTER: expired -> 401', async () => {
    const user = uniqueSipUser();
    const expired = ephemeral(user, kamailioSecret(), -60);
    expect(await registerOne(expired)).toEqual([401, 401]);
  });

  it('REGISTER: tampered -> 401', async () => {
    const user = uniqueSipUser();
    const good = ephemeral(user, kamailioSecret());
    const [exp] = good.authUser.split(':');
    // Expiry pushed out, password kept.
    expect(await registerOne({ ...good, authUser: `${Number(exp) + 86400}:${user}` })).toEqual([401, 401]);
    // Password flipped by one character.
    const flipped = good.password.startsWith('A') ? `B${good.password.slice(1)}` : `A${good.password.slice(1)}`;
    expect(await registerOne({ ...good, password: flipped })).toEqual([401, 401]);
  });

  it('REGISTER: unknown secret -> 401', async () => {
    const user = uniqueSipUser();
    expect(await registerOne(ephemeral(user, randomBytes(32).toString('hex')))).toEqual([401, 401]);
  });

  it('REGISTER: signed with `KAMAILIO_AUTH_SECRET_PREV` -> 200', async () => {
    const prev = randomBytes(32).toString('hex');
    const env = { ...process.env, KAMAILIO_AUTH_SECRET_PREV: prev };
    try {
      await recreate('kamailio', env);
      // Control: the running Kamailio really has a distinct previous secret.
      const seen = await exec('kamailio', ['printenv', 'KAMAILIO_AUTH_SECRET_PREV']);
      expect(seen.stdout.trim() === prev, 'KAMAILIO_AUTH_SECRET_PREV not passed through compose').toBe(true);
      expect(await registerOne(ephemeral(uniqueSipUser(), prev))).toEqual([401, 200]);
      expect(await registerOne(ephemeral(uniqueSipUser(), kamailioSecret()))).toEqual([401, 200]);
    } finally {
      const restore = { ...process.env };
      delete restore.KAMAILIO_AUTH_SECRET_PREV;
      await recreate('kamailio', restore);
      await flushBans();
    }
  }, 600_000);

  it('REGISTER: a credential for `devother-1001` with `From` set to `devtest-1001` -> 403', async () => {
    const cred = ephemeral('devother-1001', kamailioSecret());
    expect(await registerOne({ ...cred, user: 'devtest-1001' })).toEqual([401, 403]);
  });

  it('REGISTER: To user differs from the credential user -> 403 and no binding for the To user; matching From/To -> 200', async () => {
    const user = uniqueSipUser();
    const victim = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret());
    const [bad, control] = (
      await register([
        { ...cred, toUser: victim, freshConnection: true },
        { ...cred, freshConnection: true },
      ])
    ).attempts;
    expect(bad!.statuses, `To=${victim} with ${user}'s credential: ${JSON.stringify(bad)}`).toEqual([401, 403]);
    expect(control!.statuses, 'control: From == To').toEqual([401, 200]);
    const dump = await kamcmd(['ul.dump']);
    expect(dump.code, out(dump)).toBe(0);
    // Control proves the dump lists bindings at all; the To user must not appear.
    expect(out(dump), 'control binding missing from ul.dump').toContain(user);
    expect(out(dump), `a location binding was created for ${victim}`).not.toContain(victim);
  });

  it('REGISTER: revoked -> 403', async () => {
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret());
    expect(await registerOne(cred), 'control before revoking').toEqual([401, 200]);
    try {
      const futureCutoff = String(Math.floor(Date.now() / 1000) + 1200);
      const set = await redisApi(['SET', `revoked:${user}`, futureCutoff, 'EX', '120']);
      expect(set.stdout.trim(), out(set)).toBe('OK');
      expect(await registerOne(cred)).toEqual([401, 403]);
    } finally {
      await redisApi(['DEL', `revoked:${user}`]);
    }
  });

  // H1: REVOCATION reads the expiry from `$aU`, which Kamailio takes from Proxy-Authorization if present, else from
  // the FIRST Authorization, not necessarily the header autheph verified. A revoked (but correctly signed) credential
  // plus a second, unverifiable credential header whose username carries a far-future expiry would then pass the
  // F5 cutoff. Any request with Proxy-Authorization or more than one Authorization is refused (403) before auth.
  it('H1: a revoked credential plus a fake `Proxy-Authorization` (future expiry) -> 403; so is a valid one plus Proxy-Authorization', async () => {
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret());
    expect(await registerOne(cred), 'control before revoking').toEqual([401, 200]);
    const cutoff = Math.floor(Date.now() / 1000) + 1200;
    const fake: ExtraCredential = { header: 'Proxy-Authorization', username: `${cutoff + 600}:${user}`, password: 'not-the-signature' };
    try {
      const set = await redisApi(['SET', `revoked:${user}`, String(cutoff), 'EX', '120']);
      expect(set.stdout.trim(), out(set)).toBe('OK');
      expect(await registerOne(cred), 'control: the plain revoked credential is refused').toEqual([401, 403]);
      expect(await registerOne({ ...cred, extraCredentials: [fake] }), 'revoked + fake Proxy-Authorization').toEqual([401, 403]);
    } finally {
      await redisApi(['DEL', `revoked:${user}`]);
    }
    await flushBans();
    // Not revoked: Proxy-Authorization on a browser REGISTER is refused all the same (ambiguous credentials).
    expect(await registerOne({ ...cred, extraCredentials: [fake] }), 'valid + Proxy-Authorization').toEqual([401, 403]);
    await flushBans();
    expect(await registerOne(cred), 'control: the same credential alone still registers').toEqual([401, 200]);
  });

  it('H1: two `Authorization` headers (a fake one first or second, with a revoked or valid credential) -> 403', async () => {
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret());
    const cutoff = Math.floor(Date.now() / 1000) + 1200;
    const fake = (before: boolean): ExtraCredential => ({
      header: 'Authorization',
      username: `${cutoff + 600}:${user}`,
      password: 'not-the-signature',
      before,
    });
    try {
      const set = await redisApi(['SET', `revoked:${user}`, String(cutoff), 'EX', '120']);
      expect(set.stdout.trim(), out(set)).toBe('OK');
      expect(await registerOne({ ...cred, extraCredentials: [fake(true)] }), 'fake first, revoked second').toEqual([401, 403]);
      await flushBans();
      expect(await registerOne({ ...cred, extraCredentials: [fake(false)] }), 'revoked first, fake second').toEqual([401, 403]);
    } finally {
      await redisApi(['DEL', `revoked:${user}`]);
    }
    await flushBans();
    expect(await registerOne({ ...cred, extraCredentials: [fake(true)] }), 'not revoked, still two Authorization').toEqual([401, 403]);
    await flushBans();
    // Two copies of the SAME valid credential are refused too: the rule is "exactly one", not "no fake".
    const twin: ExtraCredential = { header: 'Authorization', username: cred.authUser, password: cred.password };
    expect(await registerOne({ ...cred, extraCredentials: [twin] }), 'duplicate valid Authorization').toEqual([401, 403]);
    await flushBans();
    expect(await registerOne(cred), 'control').toEqual([401, 200]);
  });

  it('H1: an INVITE carrying `Proxy-Authorization` is refused with 403 and FreeSWITCH gets no channel', async () => {
    await waitNoFsChannels(10_000);
    const user = uniqueSipUser();
    const r = await probe<{ statuses: Array<number | null> }>(EDGE, {
      cmd: 'invite',
      ...wssTarget(),
      ...ephemeral(user, kamailioSecret()),
      user,
      target: '9196',
      extraHeaders: [
        `Proxy-Authorization: Digest username="${Math.floor(Date.now() / 1000) + 99_999}:${user}", realm="azidtalk.local", nonce="x", uri="sip:9196@azidtalk.local", response="00000000000000000000000000000000"`,
      ],
    });
    expect(r.statuses).toEqual([403]);
    await new Promise((res) => setTimeout(res, 1000));
    expect(await fsChannelCount()).toBe(0);
  });

  it('REGISTER: Redis stopped -> 503. Redis restarted -> 200.', async () => {
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret());
    expect(await registerOne(cred), 'control with Redis up').toEqual([401, 200]);
    try {
      const stop = await compose(['stop', 'redis']);
      expect(stop.code, out(stop)).toBe(0);
      expect(await registerOne(cred)).toEqual([401, 503]);
    } finally {
      await restoreService('redis', mode);
    }
    // ndb_redis reconnects on the next command; allow a few attempts.
    let last: Array<number | null> = [];
    for (let i = 0; i < 10; i++) {
      await flushBans();
      last = await registerOne(cred);
      if (last[1] === 200) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    expect(last).toEqual([401, 200]);
  }, 300_000);

  // ---------------------------------------------------------------------------------------------------------
  // Toll-fraud gate (WSS part) and tenant isolation
  // ---------------------------------------------------------------------------------------------------------

  it('WSS INVITE without auth -> 401, and the FS channel count stays 0', async () => {
    expect(await fsChannelCount()).toBe(0);
    const r = await probe<{ statuses: Array<number | null> }>(EDGE, {
      cmd: 'invite',
      ...wssTarget(),
      user: uniqueSipUser(),
      target: '9196',
    });
    expect(r.statuses).toEqual([401]);
    await new Promise((res) => setTimeout(res, 1000));
    expect(await fsChannelCount()).toBe(0);
  });

  it('tenant isolation: a forged `X-AZ-Tenant: devother` from `devtest-1001` to 1002 reaches only `devtest-1002`; the devother probe gets nothing within 5 s', async () => {
    const secret = kamailioSecret();
    const r = await probe<{
      registrations: Record<string, Array<number | null>>;
      call: { statuses: Array<number | null> };
      received: Record<string, Array<{ ruri: string; azHeaders: string[] }>>;
    }>(EDGE, {
      cmd: 'isolation',
      ...wssTarget(),
      listeners: [ephemeral('devtest-1002', secret), ephemeral('devother-1002', secret)],
      caller: ephemeral('devtest-1001', secret),
      target: '1002',
      extraHeaders: ['X-AZ-Tenant: devother'],
      waitMs: 5000,
    });
    expect(r.registrations['devtest-1002']).toEqual([401, 200]);
    expect(r.registrations['devother-1002']).toEqual([401, 200]);
    expect(r.received['devtest-1002']?.length, `devtest-1002 got no INVITE: ${JSON.stringify(r)}`).toBeGreaterThan(0);
    expect(r.received['devother-1002'], 'devother-1002 must get nothing').toEqual([]);
    // X-AZ-* never reaches a browser.
    expect(r.received['devtest-1002']!.flatMap((i) => i.azHeaders)).toEqual([]);
    expect(r.call.statuses[0]).toBe(401);
    // The rejected bridge is torn down: FreeSWITCH is back to 0 channels (also restores state for later files).
    await waitNoFsChannels(10_000);
  }, 60_000);

  // M2: FreeSWITCH takes the caller ID from P-Asserted-Identity / Remote-Party-ID / P-Preferred-Identity when present,
  // so a browser could pose as anyone (another extension, another tenant's user) towards the callee. Kamailio strips
  // all three on WS/WSS. The callee must see the authenticated caller, devtest-1001, and no forged identity anywhere.
  it('M2: a forged P-Asserted-Identity / Remote-Party-ID / P-Preferred-Identity from `devtest-1001` does not change the caller `devtest-1002` sees', async () => {
    await waitNoFsChannels(10_000);
    const secret = kamailioSecret();
    const FORGED = 'devother-1009';
    const r = await probe<{
      registrations: Record<string, Array<number | null>>;
      call: { statuses: Array<number | null> };
      received: Record<string, Array<{ ruri: string; from: string | null; identityHeaders: string[] }>>;
    }>(EDGE, {
      cmd: 'isolation',
      ...wssTarget(),
      listeners: [ephemeral('devtest-1002', secret)],
      caller: ephemeral('devtest-1001', secret),
      target: '1002',
      extraHeaders: [
        `P-Asserted-Identity: "CEO" <sip:${FORGED}@azidtalk.local>`,
        `Remote-Party-ID: "CEO" <sip:${FORGED}@azidtalk.local>;party=calling;screen=yes;privacy=off`,
        `P-Preferred-Identity: <sip:${FORGED}@azidtalk.local>`,
      ],
      waitMs: 5000,
    });
    const j = JSON.stringify(r);
    expect(r.registrations['devtest-1002'], j).toEqual([401, 200]);
    const invites = r.received['devtest-1002'] ?? [];
    expect(invites.length, `devtest-1002 got no INVITE (the check would be vacuous): ${j}`).toBeGreaterThan(0);
    for (const inv of invites) {
      // Positive: the callee is told the authenticated caller.
      expect(inv.from ?? '', j).toMatch(/sip:devtest-1001@/);
      // Negative: the forged identity appears nowhere (From user or display name, or any identity header).
      expect(inv.from ?? '', j).not.toContain(FORGED);
      expect(inv.from ?? '', j).not.toContain('CEO');
      expect(inv.identityHeaders.join('\n'), j).not.toContain(FORGED);
    }
    await waitNoFsChannels(10_000);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------------------
  // F2: in-dialog requests from the browser side
  // ---------------------------------------------------------------------------------------------------------

  it('F2a: an in-dialog BYE/INVITE from WSS for an unknown dialog -> 481 `Call/Transaction Does Not Exist` from Kamailio, never relayed to FS', async () => {
    await waitNoFsChannels(10_000);
    const self = `<sip:${KAMAILIO_EDGE_IP}:${WSS_PORT};transport=ws;lr>`;
    const ruri = `sip:1002@${FS_VOICE_IP}:5060`;
    const r = await probe<{ results: Array<{ method: string; status: number | null; reason: string | null; provisional: number[] }> }>(
      EDGE,
      {
        cmd: 'forged-in-dialog',
        ...wssTarget(),
        requests: [
          { method: 'BYE', ruri, route: self },
          { method: 'INVITE', ruri, route: self },
        ],
      },
    );
    for (const res of r.results) {
      // FreeSWITCH's own 481 says `Call Does Not Exist`; the exact Kamailio wording proves the request never left Kamailio.
      expect(res, JSON.stringify(r.results)).toMatchObject({ status: 481, reason: 'Call/Transaction Does Not Exist', provisional: [] });
    }
    await new Promise((res) => setTimeout(res, 1000));
    expect(await fsChannelCount()).toBe(0);
  }, 60_000);

  it('F2b: on a live 9196 dialog, in-dialog requests whose next hop is not FreeSWITCH -> 403 from Kamailio, and the foreign host receives nothing', async () => {
    const sinkWhere = PROBE_IPS.wssSinkVoice;
    const sinkIp = sinkWhere.ip;
    type Reply = { status: number | null; reason: string | null; server: string | null; provisional: number[] };
    // The sink outlives the call (forged requests on a broken config would be retransmitted for a while).
    const sink = probe<{ datagrams: Array<{ from: string; startLine: string }> }>(sinkWhere, {
      cmd: 'udp-sink',
      port: 5060,
      durationMs: 45_000,
    });
    await new Promise((res) => setTimeout(res, 5000));
    // Always drain the sink (and FS) before asserting, so a failing call never leaves the sink container running.
    const call = probe<{ invite: Array<number | null>; cases?: Record<'control' | 'A' | 'B' | 'C' | 'control2' | 'bye', Reply> }>(EDGE, {
      cmd: 'dialog-next-hop',
      ...wssTarget(),
      ...ephemeral(uniqueSipUser(), kamailioSecret()),
      target: '9196',
      sink: `${sinkIp}:5060`,
    });
    const [callRes, sinkRes] = await Promise.allSettled([call, sink]);
    await waitNoFsChannels(10_000);
    if (callRes.status === 'rejected') throw callRes.reason;
    if (sinkRes.status === 'rejected') throw sinkRes.reason;
    const r = callRes.value;
    const j = JSON.stringify(r);
    expect(r.invite, j).toEqual([401, 200]);
    const c = r.cases!;
    for (const k of ['control', 'control2', 'bye'] as const) {
      expect(c[k].status, `${k}: ${j}`).toBe(200);
      expect(c[k].server, `${k} must be answered by FreeSWITCH: ${j}`).not.toMatch(/kamailio/i);
    }
    for (const k of ['A', 'B', 'C'] as const) {
      expect(c[k].status, `case ${k}: ${j}`).toBe(403);
      expect(c[k].server, `case ${k} must be refused by Kamailio: ${j}`).toMatch(/kamailio/i);
    }
    expect(sinkRes.value.datagrams, `foreign next hop ${sinkIp} received traffic`).toEqual([]);
  }, 180_000);
});
