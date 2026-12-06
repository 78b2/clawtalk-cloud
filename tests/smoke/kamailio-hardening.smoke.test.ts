// Sprint 3 security fixes, live (S): H1 (ambiguous / stray credential headers), M2 (forged caller identity), L5 (forked
// call: only the answering device owns the dialog), L6 (dev ban exemption never with advertised prod sockets).
// Kamailio units: infra/kamailio/routes/auth.cfg (H1), kamailio.cfg (M2 strip, L6 guard), routes/media.cfg (L5).
// Probe slots (helpers/probe-ips.ts): hardeningEdge, hardeningBanEdge (gets banned on purpose), forkEdge.
// State restored: revocation keys of the random users, ban/authfail htables (after every test), FS channels, and the
// fixture AoR devtest-1002 (the fork probe unregisters both devices).
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { compose, describeWithDocker, ensureStackUp } from '../helpers/docker.js';
import { PROBE_IPS, SERVICE_IPS } from '../helpers/probe-ips.js';
import {
  SIP_DOMAIN,
  ephemeral,
  flushBans,
  fsApi,
  fsChannelCount,
  kamailioSecret,
  kamcmd,
  out,
  probe,
  probeInteractive,
  redisApi,
  uniqueSipUser,
  waitNoFsChannels,
  wssTarget,
  type Cred,
} from '../helpers/stack.js';

const EDGE = PROBE_IPS.hardeningEdge;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Far-future expiry an attacker would put in an unverified header to dodge the F5 cutoff. */
const FUTURE = '999999999999';

/** A credential header the server never challenged for: foreign realm, dummy nonce/response. */
const fakeCred = (header: 'Authorization' | 'Proxy-Authorization', user: string, uri: string) =>
  `${header}: Digest username="${FUTURE}:${user}", realm="other.invalid", nonce="x", uri="${uri}", response="00000000000000000000000000000000"`;

type Extra =
  | { line: string; before?: boolean }
  | { header: 'Authorization' | 'Proxy-Authorization'; username: string; password: string; before?: boolean };
type RegisterResult = { attempts: Array<{ statuses: Array<number | null>; reason: string | null }> };

const registerAttempts = (
  where: typeof EDGE,
  attempts: Array<Partial<Cred> & { user: string; extraCredentials?: Extra[]; expires?: number }>,
) => probe<RegisterResult>(where, { cmd: 'register', ...wssTarget(), attempts });

const registerOne = async (cred: Cred & { extraCredentials?: Extra[] }) => (await registerAttempts(EDGE, [cred])).attempts[0]!.statuses;

const inviteOne = (cred: Cred, opts: { authHeadersBefore?: string[]; authHeadersAfter?: string[]; repeatAuth?: boolean } = {}) =>
  probe<{ statuses: Array<number | null> }>(EDGE, { cmd: 'invite', ...wssTarget(), ...cred, target: '9196', ...opts });

async function revoke(user: string): Promise<void> {
  const cutoff = String(Math.floor(Date.now() / 1000) + 1200);
  const set = await redisApi(['SET', `revoked:${user}`, cutoff, 'EX', '120']);
  expect(set.stdout.trim(), out(set)).toBe('OK');
}

async function ulDump(): Promise<string> {
  const r = await kamcmd(['ul.dump']);
  expect(r.code, out(r)).toBe(0);
  return out(r);
}

/** Lines of a `uuid_dump`. */
const dumpLines = (dump: string) => dump.split(/\r?\n/).map((l) => l.trim());
const dumpValue = (dump: string, key: string) =>
  dumpLines(dump)
    .find((l) => l.startsWith(`${key}: `))
    ?.slice(key.length + 2);

function parseChannelUuids(showChannels: string): string[] {
  return showChannels
    .split(/\r?\n/)
    .map((l) => l.split(',')[0]?.trim() ?? '')
    .filter((u) => UUID_RE.test(u));
}

async function waitChannels(n: number): Promise<string[]> {
  let uuids: string[] = [];
  await vi.waitFor(
    async () => {
      uuids = parseChannelUuids(await fsApi('show channels'));
      expect(uuids.length).toBe(n);
    },
    { timeout: 5_000, interval: 200 },
  );
  return uuids;
}

/** Holds a call through the dial-and-hold probe, dumps every FS channel while it is up, then lets it hang up. */
async function dumpsDuringCall(
  request: Record<string, unknown>,
  channels: number,
): Promise<{ invite: Array<number | null>; dumps: string[] }> {
  await waitNoFsChannels(10_000);
  const dumps: string[] = [];
  let failed = false;
  try {
    const r = await probeInteractive<{ invite: Array<number | null> }>(
      EDGE,
      { cmd: 'dial-and-hold', ...wssTarget(), ...request },
      async () => {
        for (const uuid of await waitChannels(channels)) dumps.push(await fsApi(`uuid_dump ${uuid}`));
      },
    );
    return { invite: r.invite, dumps };
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    if (failed) await fsApi('hupall NORMAL_CLEARING').catch(() => undefined);
    await waitNoFsChannels(10_000).catch(() => undefined);
  }
}

await describeWithDocker('3 Smoke: Kamailio hardening (H1, M2, L5, L6)', () => {
  beforeAll(async () => {
    const up = await ensureStackUp();
    if (up.code !== 0) throw new Error(`stack did not come up: ${out(up)}`);
    await flushBans();
  });

  afterEach(async () => {
    await flushBans();
  });

  // ---------------------------------------------------------------------------------------------------------
  // H1: REVOCATION reads the expiry from $aU, which Kamailio takes from Proxy-Authorization if present, else the
  // FIRST Authorization. An unverified header with a far-future expiry must never get a revoked credential through.
  // ---------------------------------------------------------------------------------------------------------

  it('H1: revoked credential + stray `Proxy-Authorization` (999999999999:<user>) -> 403 on REGISTER (no binding) and INVITE', async () => {
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret());
    try {
      await revoke(user);
      // Controls: the revoked credential alone is refused both ways.
      expect(await registerOne(cred), 'control: revoked REGISTER').toEqual([401, 403]);
      expect((await inviteOne(cred)).statuses, 'control: revoked INVITE').toEqual([401, 403]);
      await flushBans();

      const reg = await registerOne({ ...cred, extraCredentials: [{ line: fakeCred('Proxy-Authorization', user, `sip:${SIP_DOMAIN}`) }] });
      expect(reg, 'REGISTER revoked + Proxy-Authorization').toEqual([401, 403]);
      expect(await ulDump(), `a binding was created for ${user}`).not.toContain(user);

      const inv = await inviteOne(cred, { authHeadersAfter: [fakeCred('Proxy-Authorization', user, `sip:9196@${SIP_DOMAIN}`)] });
      expect(inv.statuses, 'INVITE revoked + Proxy-Authorization').toEqual([401, 403]);
      expect(await fsChannelCount()).toBe(0);
    } finally {
      await redisApi(['DEL', `revoked:${user}`]);
    }
  });

  it('H1: revoked credential behind a fake FIRST `Authorization` (realm other.invalid) -> 403 on REGISTER and INVITE', async () => {
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret());
    try {
      await revoke(user);
      const reg = await registerOne({
        ...cred,
        extraCredentials: [{ line: fakeCred('Authorization', user, `sip:${SIP_DOMAIN}`), before: true }],
      });
      expect(reg).toEqual([401, 403]);
      expect(await ulDump(), `a binding was created for ${user}`).not.toContain(user);
      await flushBans();
      const inv = await inviteOne(cred, { authHeadersBefore: [fakeCred('Authorization', user, `sip:9196@${SIP_DOMAIN}`)] });
      expect(inv.statuses).toEqual([401, 403]);
      expect(await fsChannelCount()).toBe(0);
    } finally {
      await redisApi(['DEL', `revoked:${user}`]);
    }
  });

  it('H1: a FRESH credential sent twice, or with any `Proxy-Authorization`, -> 403 on REGISTER and INVITE; alone it passes', async () => {
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret());
    const twin: Extra = { header: 'Authorization', username: cred.authUser, password: cred.password };
    expect(await registerOne({ ...cred, extraCredentials: [twin] }), 'REGISTER: two identical Authorization').toEqual([401, 403]);
    await flushBans();
    const anyProxy: Extra = {
      line: `Proxy-Authorization: Digest username="abc:${user}", realm="${SIP_DOMAIN}", nonce="x", uri="sip:${SIP_DOMAIN}", response="0"`,
    };
    expect(await registerOne({ ...cred, extraCredentials: [anyProxy] }), 'REGISTER: + any Proxy-Authorization').toEqual([401, 403]);
    expect(await ulDump()).not.toContain(user);
    await flushBans();
    expect((await inviteOne(cred, { repeatAuth: true })).statuses, 'INVITE: two identical Authorization').toEqual([401, 403]);
    await flushBans();
    expect(
      (
        await inviteOne(cred, {
          authHeadersAfter: [
            `Proxy-Authorization: Digest username="abc:${user}", realm="${SIP_DOMAIN}", nonce="x", uri="sip:9196@${SIP_DOMAIN}", response="0"`,
          ],
        })
      ).statuses,
      'INVITE: + any Proxy-Authorization',
    ).toEqual([401, 403]);
    expect(await fsChannelCount()).toBe(0);
    await flushBans();
    // Positive control: the same fresh credential alone registers (so the 403s are the duplicate-header rule).
    expect(await registerOne(cred), 'control').toEqual([401, 200]);
  });

  it('H1: 6 requests with duplicate credential headers from one (non-exempt) IP put it in `ipban`', async () => {
    const where = PROBE_IPS.hardeningBanEdge;
    const user = uniqueSipUser();
    const cred = ephemeral(user, kamailioSecret());
    const twin: Extra = { header: 'Authorization', username: cred.authUser, password: cred.password };
    try {
      await flushBans();
      const before = await kamcmd(['htable.dump', 'ipban']);
      expect(out(before), 'precondition: ip not banned').not.toContain(where.ip);
      const r = await registerAttempts(where, [...Array.from({ length: 6 }, () => ({ ...cred, extraCredentials: [twin] })), { ...cred }]);
      const statuses = r.attempts.map((a) => a.statuses);
      for (let i = 0; i < 6; i++) expect(statuses[i], `attempt ${i + 1}: ${JSON.stringify(statuses)}`).toEqual([401, 403]);
      const dump = await kamcmd(['htable.dump', 'ipban']);
      expect(out(dump), 'ipban entry for the probe IP').toContain(where.ip);
      // Banned: even a clean request from that IP gets no answer now.
      expect(statuses[6], JSON.stringify(statuses)).toEqual([null]);
    } finally {
      await flushBans();
    }
    const after = await kamcmd(['htable.dump', 'ipban']);
    expect(out(after), 'flushed').not.toContain(where.ip);
  }, 90_000);

  it('H1: on a live 9196 call FreeSWITCH sees no `Authorization` / `Proxy-Authorization` (uuid_dump)', async () => {
    const { invite, dumps } = await dumpsDuringCall({ ...ephemeral('devtest-1001', kamailioSecret()), target: '9196' }, 1);
    expect(invite).toEqual([401, 200]);
    expect(dumps).toHaveLength(1);
    // Positive control: the dump is a real channel dump.
    expect(dumpValue(dumps[0]!, 'variable_azid_sip_user')).toBe('devtest-1001');
    const leaked = dumpLines(dumps[0]!).filter((l) => /authorization/i.test(l.split(':')[0] ?? ''));
    expect(leaked).toEqual([]);
    expect(dumps[0]).not.toMatch(/Digest username=/i);
  }, 90_000);

  // ---------------------------------------------------------------------------------------------------------
  // M2: browsers never assert identity. FreeSWITCH would take caller ID from PAI / RPID / PPI.
  // ---------------------------------------------------------------------------------------------------------

  const FORGED_HEADERS = [
    'P-Asserted-Identity: "CEO" <sip:+15550000000@azidtalk.local>',
    'Remote-Party-ID: "CEO" <sip:+15550000001@azidtalk.local>;party=calling;screen=yes;privacy=off',
    'P-Preferred-Identity: "CEO" <sip:+15550000002@azidtalk.local>',
  ];
  const expectNoForgedIdentity = (dump: string, sipUser: string) => {
    expect(dumpValue(dump, 'Caller-Caller-ID-Number')).toBe(sipUser);
    expect(dumpValue(dump, 'variable_effective_caller_id_number')).toBe(sipUser);
    for (const v of ['variable_sip_P-Asserted-Identity', 'variable_sip_Remote-Party-ID', 'variable_sip_P-Preferred-Identity']) {
      expect(dumpValue(dump, v), v).toBeUndefined();
    }
    expect(dump).not.toMatch(/\+1555000000[0-2]|CEO/);
  };

  it('M2: a 9196 call with forged PAI/RPID/PPI: caller ID stays the authenticated <sipUser>, no identity variables', async () => {
    const { invite, dumps } = await dumpsDuringCall(
      { ...ephemeral('devtest-1001', kamailioSecret()), target: '9196', extraHeaders: FORGED_HEADERS },
      1,
    );
    expect(invite).toEqual([401, 200]);
    expectNoForgedIdentity(dumps[0]!, 'devtest-1001');
  }, 90_000);

  it('M2: bridged devtest-1001 -> 1002 with forged PAI/RPID/PPI: neither leg carries the forged identity', async () => {
    const secret = kamailioSecret();
    const { invite, dumps } = await dumpsDuringCall(
      { ...ephemeral('devtest-1001', secret), listener: ephemeral('devtest-1002', secret), target: '1002', extraHeaders: FORGED_HEADERS },
      2,
    );
    expect(invite).toEqual([401, 200]);
    expect(dumps).toHaveLength(2);
    // Both legs: the caller is devtest-1001 (the B-leg's caller ID is the A-leg's).
    for (const d of dumps) expectNoForgedIdentity(d, 'devtest-1001');
  }, 90_000);

  // ---------------------------------------------------------------------------------------------------------
  // L5: forked FS -> browser INVITE. Only the device that answered owns the dialog.
  // ---------------------------------------------------------------------------------------------------------

  it('L5: two devices of one user; A only rings, B answers: A’s in-dialog BYE -> 481/403 (and 403 on tagB hijack), B’s BYE -> 200', async () => {
    await waitNoFsChannels(10_000);
    const secret = kamailioSecret();
    type Reply = { status: number | null; reason: string | null; server: string | null };
    const r = await probe<{
      registrations: { A: Array<number | null>; B: Array<number | null> };
      invite: Array<number | null>;
      aGotInvite: boolean;
      bGotInvite: boolean;
      aInDialog?: Reply;
      aConfirmedHijack?: Reply;
      bBye?: Reply;
      unregister?: { A: Array<number | null>; B: Array<number | null> };
    }>(PROBE_IPS.forkEdge, {
      cmd: 'fork-answer',
      ...wssTarget(),
      callee: ephemeral('devtest-1002', secret),
      caller: ephemeral('devtest-1001', secret),
      target: '1002',
    });
    const j = JSON.stringify(r);
    try {
      expect(r.registrations, j).toEqual({ A: [401, 200], B: [401, 200] });
      expect(r.invite, j).toEqual([401, 200]);
      // Both forks really rang (otherwise A's refusal would prove nothing).
      expect(r.aGotInvite && r.bGotInvite, j).toBe(true);
      expect([403, 481], `ringing-only device acted in the dialog: ${j}`).toContain(r.aInDialog?.status);
      expect(r.aInDialog?.server ?? '', `A's refusal must come from Kamailio: ${j}`).toMatch(/kamailio/i);
      expect(r.aConfirmedHijack?.status, `A spoofing tagB must hit F2 ws_conid 403: ${j}`).toBe(403);
      expect(r.aConfirmedHijack?.server ?? '', `A tagB refusal must come from Kamailio: ${j}`).toMatch(/kamailio/i);
      expect(r.bBye?.status, `answering device's BYE: ${j}`).toBe(200);
      expect(r.unregister, j).toEqual({ A: [401, 200], B: [401, 200] });
    } finally {
      await waitNoFsChannels(10_000).catch(async () => {
        await fsApi('hupall NORMAL_CLEARING').catch(() => undefined);
      });
    }
    expect(await fsChannelCount()).toBe(0);
  }, 90_000);

  // ---------------------------------------------------------------------------------------------------------
  // L6: the dev-only ban exemption must never run with the prod (advertised public address) sockets.
  // ---------------------------------------------------------------------------------------------------------

  it('REFER: only a 3-6 digit target in our domain, or Replaces of the SAME user\'s live dialog, reaches FreeSWITCH', async () => {
    await waitNoFsChannels(10_000);
    const me = uniqueSipUser();
    const victim = uniqueSipUser();
    const refer = (...headers: string[]) => ({ method: 'REFER', headers });
    const rep = '?Replaces={CALLID}%3Bto-tag%3D{TTAG}%3Bfrom-tag%3D{FTAG}';
    const bad = [
      refer(),
      refer('Refer-To: <sip:15551234567@azidtalk.local>'),
      refer('Refer-To: <sip:9196@attacker.example>'),
      refer('Refer-To: <sip:9196@azidtalk.local.attacker.example>'),
      refer('Refer-To: <sip:9196,x@azidtalk.local>'),
      refer('Refer-To: <sip:9196@azidtalk.local;maddr=203.0.113.1>'),
      refer('Refer-To: <sip:9196@azidtalk.local?X-AZ-Tenant=devother>'),
      refer('Refer-To: <tel:+15551234567>'),
      refer('r: <sip:15551234567@azidtalk.local>'),
      refer('Refer-To: <sip:9196@azidtalk.local>', 'Refer-To: <sip:15551234567@attacker.example>'),
      refer('Refer-To: <sip:9196@azidtalk.local>', 'r: <sip:15551234567@attacker.example>'),
      refer('Refer-To: <sip:9196@azidtalk.local>, <sip:1@attacker.example>'),
      // mod_sofia dials the URI itself when it doesn't know the dialog.
      refer('Refer-To: <sip:15551234567@attacker.example?Replaces=bogus%3Bto-tag%3Dx%3Bfrom-tag%3Dy>'),
      refer('Refer-To: <sip:15551234567@azidtalk.local?Replaces=bogus%3Bto-tag%3Dx%3Bfrom-tag%3Dy>'),
      refer(`Refer-To: <sip:9196@attacker.example${rep}>`),
      { ...refer(`Refer-To: <sip:9196@azidtalk.local${rep}>`), other: 'victim' },
    ];
    const run = (requests: object[]) =>
      probe<{ setup: unknown; statuses: Array<number | null> }>(EDGE, {
        cmd: 'in-dialog-requests',
        ...wssTarget(),
        ...ephemeral(me, kamailioSecret()),
        victim: ephemeral(victim, kamailioSecret()),
        requests,
      });
    const r = await run([...bad, { method: 'MESSAGE', headers: [] }]);
    expect(r.setup).toBe('ok');
    expect(r.statuses).toEqual([...bad.map(() => 403), 405]);
    // Positive controls, one per call: both legitimate transfers get through to FreeSWITCH.
    await waitNoFsChannels(10_000);
    expect(await run([refer('Refer-To: <sip:9196@azidtalk.local>')])).toEqual({ setup: 'ok', statuses: [202] });
    await waitNoFsChannels(10_000);
    expect(await run([{ ...refer(`Refer-To: "x" <sip:9196@${SERVICE_IPS.freeswitchVoice}:5060;transport=udp${rep}>`), other: 'own' }])).toEqual({ setup: 'ok', statuses: [202] });
    await waitNoFsChannels(15_000);
  });

  it('a 5th simultaneous call of one user gets 486; another user is not affected, and hanging up frees the slots', async () => {
    const calls = (user: string, count: number) =>
      probe<{ statuses: Array<number | null> }>(EDGE, { cmd: 'simultaneous-calls', ...wssTarget(), ...ephemeral(user, kamailioSecret()), count });
    await waitNoFsChannels(10_000);
    const user = uniqueSipUser();
    const five = await calls(user, 5);
    const other = await calls(uniqueSipUser(), 1);
    expect(five.statuses).toEqual([200, 200, 200, 200, 486]);
    expect(other.statuses).toEqual([200]);
    await waitNoFsChannels(10_000);
    expect((await calls(user, 1)).statuses).toEqual([200]);
    await waitNoFsChannels(10_000);
  });

  it('L6: `kamailio -c` fails with DEV_NAT_EXEMPT + WITH_ADVERTISE, and passes with each define alone (and none)', async () => {
    const check = (defines: string[]) =>
      compose(
        [
          'exec',
          '-T',
          '-e',
          // WITH_ADVERTISE reads KAMAILIO_PUBLIC_IP (#!defenvs); a documentation address is enough for a syntax check.
          'KAMAILIO_PUBLIC_IP=203.0.113.10',
          'kamailio',
          'kamailio',
          '-c',
          '-f',
          '/etc/kamailio/kamailio.cfg',
          ...defines.flatMap((d) => ['-A', d]),
        ],
        { timeoutMs: 60_000 },
      );
    const both = await check(['DEV_NAT_EXEMPT', 'WITH_ADVERTISE']);
    expect(both.code, `both defines accepted:\n${out(both)}`).not.toBe(0);
    expect(out(both)).toMatch(/L6_FATAL_DEV_NAT_EXEMPT_and_WITH_ADVERTISE_must_not_both_be_defined/);
    for (const defines of [['DEV_NAT_EXEMPT'], ['WITH_ADVERTISE'], []]) {
      const r = await check(defines);
      expect(r.code, `kamailio -c ${defines.join(' ') || '(no defines)'}:\n${out(r)}`).toBe(0);
    }
  }, 120_000);
});
