// Sprint 5: routing administration (RBAC, tenant isolation) and the outbound ESL server + flow executor against a
// scripted FreeSWITCH that speaks the real wire protocol. Audio storage is in memory; live audio is tests/e2e/sprint5.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { CallFlowRecord, RingGroupRecord, VoicemailRecord } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import { Subject } from 'rxjs';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { CallEventSource, type CallEvent, type LiveLegs } from '../../src/common/contracts/call-events.js';
import { seedAuthFixtures, type AuthFixtures, type AuthTenantFixture } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_FS_ESL_PASSWORD, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };
const position = { x: 0, y: 0 };
const MENU = 'tone_stream://%(400,200,440)';

interface Cmd {
  app: string;
  arg: string;
}

/** Plays FreeSWITCH: connects out, answers `connect`, completes every app with `reply` channel variables. */
function inboundCall(
  port: number,
  opts: { dialed: string; tenant?: string; uuid?: string; reply?: (c: Cmd) => Record<string, string> | Promise<Record<string, string>>; afterBridge?: 'hangup' },
): Promise<Cmd[]> {
  const uuid = opts.uuid ?? randomUUID();
  const cmds: Cmd[] = [];
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    const event = (headers: Record<string, string>) => {
      const body = JSON.stringify({ 'Unique-ID': uuid, ...headers });
      sock.write(`Content-Length: ${Buffer.byteLength(body)}\nContent-Type: text/event-json\n\n${body}`);
    };
    sock.setTimeout(10_000, () => sock.destroy(new Error('call timed out')));
    sock.on('error', reject);
    sock.on('close', () => resolve(cmds));
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
        const lines = buf.slice(0, i).split('\n');
        buf = buf.slice(i + 2);
        if (lines[0] === 'connect') {
          const vars = opts.tenant ? `variable_azid_tenant_slug: ${opts.tenant}\n` : '';
          sock.write(
            `Content-Type: command/reply\nReply-Text: +OK\nUnique-ID: ${uuid}\nCaller-Caller-ID-Number: 15550100\n` +
              `variable_azid_dialed_number: ${encodeURIComponent(opts.dialed)}\n${vars}\n`,
          );
          continue;
        }
        sock.write('Content-Type: command/reply\nReply-Text: +OK\n\n');
        if (!lines[0]!.startsWith('sendmsg')) continue;
        const h = Object.fromEntries(lines.slice(1).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]));
        const cmd = { app: h['execute-app-name']!, arg: h['execute-app-arg'] ?? '' };
        cmds.push(cmd);
        if (cmd.app === 'bridge' && opts.afterBridge === 'hangup') {
          // hangup_after_bridge=true: FreeSWITCH ends the call itself.
          void Promise.resolve(opts.reply?.(cmd) ?? {}).then((vars) =>
            event({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE', variable_billsec: '7', ...vars }),
          );
        } else if (cmd.app === 'hangup') {
          event({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE', variable_billsec: '7' });
        } else {
          void Promise.resolve(opts.reply?.(cmd) ?? {}).then((vars) =>
            event({ 'Event-Name': 'CHANNEL_EXECUTE_COMPLETE', Application: cmd.app, 'Application-UUID': h['Event-UUID']!, ...vars }),
          );
        }
      }
    });
  });
}

describeRedis('Sprint 5 inbound routing', () => {
  const callEvents$ = new Subject<CallEvent>();
  const liveLegs$ = new Subject<LiveLegs>();
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let eslPort: number;
  let baseUrl: string;
  let stored: Map<string, Buffer>;
  let deleted: string[];
  let failUpload = false;
  let presenceKeys: string[] = [];

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    applyApiTestEnv({
      REDIS_URL,
      TRUST_PROXY_HOPS: '1',
      // Port 9 is never reached: the bridge is replaced; non-empty only enables the outbound server.
      FS_ESL_NODES: '127.0.0.1:9',
      FS_ESL_PASSWORD: TEST_FS_ESL_PASSWORD,
      OUTBOUND_ESL_PORT: '0',
    });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { EslBridgeService } = await import('../../src/modules/telephony/esl/esl-bridge.service.js');
    const { S3StorageService } = await import('../../src/modules/storage/s3-storage.service.js');
    const { FsRecordingBridgeService } = await import('../../src/modules/storage/fs-recording-bridge.service.js');
    const { OutboundEslServer } = await import('../../src/modules/routing/outbound-esl.server.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EslBridgeService)
      .useValue({ events$: callEvents$, liveLegs$: liveLegs$, api: () => Promise.resolve(''), bgapi: () => Promise.resolve('') })
      .overrideProvider(CallEventSource)
      .useValue({ events$: callEvents$, liveLegs$: liveLegs$ })
      .overrideProvider(S3StorageService)
      .useValue({
        putObject: ({ key, body }: { key: string; body: Buffer }) => {
          if (failUpload) return Promise.reject(new Error('s3 down'));
          stored.set(key, body);
          return Promise.resolve({ bucket: 'b', key, sizeBytes: body.length });
        },
        getObject: ({ key }: { key: string }) => Promise.resolve(stored.has(key) ? { body: stored.get(key), contentType: 'audio/wav' } : null),
      })
      .overrideProvider(FsRecordingBridgeService)
      .useValue({
        containerPath: (rel: string) => `/var/lib/freeswitch/recordings/${rel}`,
        readRecording: () => Promise.resolve(Buffer.from('RIFFfake')),
        deleteRecording: (rel: string) => Promise.resolve(void deleted.push(rel)),
      })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${((app.getHttpServer() as Server).address() as net.AddressInfo).port}`;
    eslPort = app.get(OutboundEslServer).port!;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (redis) {
      await clearFixtureRedisKeys(redis).catch(() => undefined);
      if (presenceKeys.length) await redis.del(...presenceKeys).catch(() => undefined);
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    stored = new Map();
    deleted = [];
    failUpload = false;
    await clearFixtureRedisKeys(redis);
    if (presenceKeys.length) await redis.del(...presenceKeys);
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    presenceKeys = [];
  });

  let ip = 1;
  async function login(email: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .set({ ...CSRF, 'x-forwarded-for': `198.51.100.${(ip++ % 200) + 1}` })
      .send({ email, password: fx.password });
    expect(res.status, res.text).toBe(200);
    return (res.body as { accessToken: string }).accessToken;
  }
  const call = (method: 'get' | 'post' | 'patch' | 'delete', path: string, token: string, body?: object) => {
    const r = request(app.getHttpServer())[method](path).set('Authorization', `Bearer ${token}`);
    return body ? r.send(body) : r;
  };
  const group = async (token: string, memberUserIds: string[], extra: object = {}) =>
    (await call('post', '/ring-groups', token, { name: 'G', strategy: 'RING_ALL', memberUserIds, ...extra }).expect(201)).body as RingGroupRecord;

  /** entry -> menu: 1 = ring group, 2/timeout = voicemail; group timeout = voicemail. */
  const flow = (ringGroupId: string, vm: object = {}) => ({
    entryNodeId: 'entry',
    nodes: [
      { id: 'entry', type: 'ENTRY', position, data: {} },
      { id: 'menu', type: 'IVR_MENU', position, data: { promptAudio: MENU } },
      { id: 'grp', type: 'RING_GROUP', position, data: { ringGroupId } },
      { id: 'vm', type: 'VOICEMAIL', position, data: { maxSeconds: 10, ...vm } },
    ],
    edges: [
      { id: '1', source: 'entry', target: 'menu', condition: 'default' },
      { id: '2', source: 'menu', target: 'grp', condition: '1' },
      { id: '3', source: 'menu', target: 'vm', condition: 'default' },
      { id: '4', source: 'grp', target: 'vm', condition: 'timeout' },
    ],
  });
  async function did(t: AuthTenantFixture, number: string, callFlowId: string | null, enabled = true): Promise<string> {
    const id = randomUUID();
    await asOwner(owner, t.id, (c) =>
      c.query(
        `INSERT INTO did_numbers (id, tenant_id, tenant_slug, number, call_flow_id, enabled, updated_at) VALUES ($1,$2,$3,$4,$5,$6,now())`,
        [id, t.id, t.slug, number, callFlowId, enabled],
      ),
    );
    return id;
  }
  async function setStatus(t: AuthTenantFixture, userId: string, status: string, idleSinceMs = Date.now()): Promise<void> {
    const key = `presence:t:${t.id}:u:${userId}`;
    presenceKeys.push(key);
    await redis.set(key, JSON.stringify({ status, updatedAt: new Date().toISOString(), afterCallWorkUntil: null, idleSinceMs }), 'EX', 600);
  }
  /** Tenant A with group [agent1, agent2], the flow above and DID 9001. */
  async function setup(groupExtra: object = {}, vm: object = {}, flowExtra: object = {}) {
    const admin = await login(fx.A.admin.email);
    const g = await group(admin, [fx.A.agent1.id, fx.A.agent2.id], groupExtra);
    const f = (await call('post', '/call-flows', admin, { name: 'F', flowJson: flow(g.id, vm), ...flowExtra }).expect(201)).body as CallFlowRecord;
    const didId = await did(fx.A, '9001', f.id);
    return { admin, g, f, didId };
  }
  const press = (digit: string, rest: (c: Cmd) => Record<string, string> = () => ({})) => (c: Cmd): Record<string, string> =>
    c.app === 'play_and_get_digits' ? { variable_azid_ivr_digit: digit } : rest(c);
  const apps = (cmds: Cmd[]) => cmds.map((c) => c.app);

  it('RBAC: Agents cannot read or write routing, Supervisors read only, Admins write', async () => {
    const { f, g, didId } = await setup();
    const agent = await login(fx.A.agent1.email);
    const sup = await login(fx.A.supervisor.email);
    for (const path of ['/call-flows', '/numbers', '/ring-groups', '/recordings']) {
      await call('get', path, agent).expect(403);
      await call('get', path, sup).expect(200);
      await request(app.getHttpServer()).get(path).expect(401);
    }
    for (const t of [agent, sup]) {
      await call('post', '/call-flows', t, { name: 'x', flowJson: flow(g.id) }).expect(403);
      await call('patch', `/call-flows/${f.id}`, t, { name: 'x' }).expect(403);
      await call('delete', `/call-flows/${f.id}`, t).expect(403);
      await call('patch', `/numbers/${didId}`, t, { enabled: false }).expect(403);
      await call('post', '/ring-groups', t, { name: 'x', strategy: 'RING_ALL', memberUserIds: [] }).expect(403);
      await call('delete', `/ring-groups/${g.id}`, t).expect(403);
    }
  });

  it('a tenant cannot read, change, reference or claim anything of another tenant', async () => {
    const { f, g, didId } = await setup();
    const b = await login(fx.B.admin.email);
    for (const path of ['/call-flows', '/numbers', '/ring-groups', '/voicemails', '/recordings']) {
      expect((await call('get', path, b).expect(200)).body).toEqual([]);
    }
    await call('patch', `/call-flows/${f.id}`, b, { name: 'x' }).expect(404);
    await call('delete', `/call-flows/${f.id}`, b).expect(404);
    await call('patch', `/numbers/${didId}`, b, { enabled: false }).expect(404);
    await call('patch', `/ring-groups/${g.id}`, b, { name: 'x' }).expect(404);
    await call('delete', `/ring-groups/${g.id}`, b).expect(404);
    await call('post', '/call-flows', b, { name: 'x', flowJson: flow(g.id) }).expect(400);
    await call('post', '/ring-groups', b, { name: 'x', strategy: 'RING_ALL', memberUserIds: [fx.A.agent1.id] }).expect(400);
    const gb = await group(b, [fx.B.agent1.id]);
    await call('post', '/call-flows', b, { name: 'x', flowJson: flow(gb.id, { recipientUserId: fx.A.agent1.id }) }).expect(400);
    const didB = await did(fx.B, '9002', null);
    await call('patch', `/numbers/${didB}`, b, { callFlowId: f.id }).expect(400);
    // No route creates or renumbers a DID.
    await call('post', '/numbers', b, { number: '+15550100' }).expect(404);
    await call('patch', `/numbers/${didB}`, b, { number: '9001' }).expect(400);
    await call('patch', '/numbers/not-a-uuid', b, { enabled: true }).expect(404);
  });

  it('refuses a flow carrying a FreeSWITCH expansion, and unknown body fields', async () => {
    const admin = await login(fx.A.admin.email);
    const g = await group(admin, [fx.A.agent1.id]);
    const evil = flow(g.id);
    (evil.nodes[1]!.data as { promptAudio: string }).promptAudio = 'tone_stream://${system(id)}';
    await call('post', '/call-flows', admin, { name: 'x', flowJson: evil }).expect(400);
    await call('post', '/call-flows', admin, { name: 'x', flowJson: flow(g.id), tenantId: fx.B.id }).expect(400);
  });

  it('in-use flows and groups answer 409; deleting a referenced user keeps the voicemail', async () => {
    const { admin, f, g, didId } = await setup();
    await call('delete', `/call-flows/${f.id}`, admin).expect(409);
    await call('delete', `/ring-groups/${g.id}`, admin).expect(409);
    await call('patch', `/numbers/${didId}`, admin, { callFlowId: null }).expect(200);
    await call('delete', `/call-flows/${f.id}`, admin).expect(204);
    await call('delete', `/ring-groups/${g.id}`, admin).expect(204);
    await asOwner(owner, fx.A.id, async (c) => {
      await c.query(
        `INSERT INTO voicemails (tenant_id, did_number, caller_number, recipient_user_id, s3_bucket, s3_key) VALUES ($1,'9001','1',$2,'b','k')`,
        [fx.A.id, fx.A.agent2.id],
      );
      await c.query('DELETE FROM users WHERE id = $1', [fx.A.agent2.id]);
      expect((await c.query('SELECT recipient_user_id, tenant_id FROM voicemails')).rows).toEqual([{ recipient_user_id: null, tenant_id: fx.A.id }]);
    });
  });

  it('unknown, disabled, unrouted and suspended-tenant numbers are refused before any media', async () => {
    const { didId, f } = await setup();
    const refused = [{ app: 'hangup', arg: 'UNALLOCATED_NUMBER' }];
    expect(await inboundCall(eslPort, { dialed: '9099', tenant: fx.A.slug })).toEqual(refused);
    await asOwner(owner, fx.A.id, (c) => c.query('UPDATE did_numbers SET enabled = false WHERE id = $1', [didId]));
    expect(await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug })).toEqual(refused);
    await asOwner(owner, fx.A.id, (c) => c.query('UPDATE did_numbers SET enabled = true, call_flow_id = NULL WHERE id = $1', [didId]));
    expect(await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug })).toEqual(refused);
    await asOwner(owner, fx.A.id, async (c) => {
      await c.query('UPDATE did_numbers SET call_flow_id = $2 WHERE id = $1', [didId, f.id]);
      await c.query(`UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1`, [fx.A.id]);
    });
    expect(await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug })).toEqual(refused);
  });

  it("another tenant's browser, and any call without a valid tenant, cannot reach a DID", async () => {
    await setup();
    for (const tenant of [fx.B.slug, undefined, 'x', 'DEVTEST', 'devtest%0a']) {
      expect(await inboundCall(eslPort, { dialed: '9001', ...(tenant ? { tenant } : {}) })).toEqual([{ app: 'hangup', arg: 'UNALLOCATED_NUMBER' }]);
    }
  });

  const hungup = (legId: string, sipUser: string | null = null): CallEvent => ({
    type: 'call.hungup', tenantId: fx.A.id, callId: legId, legId, leg: 'A', sipUser, caller: null, destination: null, node: 'n:1',
    at: new Date(), cause: 'NORMAL_CLEARING', startedAt: new Date(), answeredAt: new Date(), endedAt: new Date(), billsec: 42,
  });

  it('a transferred call is not hung up, and its recording is stored only when it really ends', async () => {
    const { admin } = await setup({}, {}, { recordCalls: true });
    await setStatus(fx.A, fx.A.agent1.id, 'ONLINE');
    const uuid = randomUUID();
    const cmds = inboundCall(eslPort, {
      dialed: '9001', tenant: fx.A.slug, uuid,
      reply: press('1', (c): Record<string, string> => (c.app === 'bridge' ? { variable_originate_disposition: 'SUCCESS', variable_dialed_user: fx.A.agent1.sipUser! } : {})),
    });
    await new Promise((r) => setTimeout(r, 6_500)); // past the 5 s the socket is waited on
    expect((await call('get', '/recordings', admin)).body).toEqual([]);
    expect(deleted).toEqual([]);
    callEvents$.next(hungup(uuid));
    expect(apps(await cmds)).not.toContain('hangup');
    await expect.poll(async () => (await call('get', '/recordings', admin)).body as object[]).toMatchObject([{ callUuid: uuid, durationSec: 42 }]);
  });

  it('an Agent is not left "on a call" by a lost hangup or by a leg that ends under another SIP User', async () => {
    await setup();
    await setStatus(fx.A, fx.A.agent1.id, 'ONLINE');
    const started = (legId: string): CallEvent => ({
      type: 'call.started', tenantId: fx.A.id, callId: legId, legId, leg: 'A', sipUser: fx.A.agent1.sipUser, caller: null, destination: null, node: 'n:1', at: new Date(),
    });
    const rings = async () => apps(await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug, reply: press('1') })).includes('bridge');
    expect(await rings()).toBe(true);
    callEvents$.next(started('leg-1'));
    expect(await rings()).toBe(false);
    callEvents$.next(hungup('leg-1', fx.A.agent2.sipUser));
    expect(await rings()).toBe(true);
    callEvents$.next(started('leg-2'));
    liveLegs$.next({ node: 'n:1', legIds: new Set(['leg-2']) });
    liveLegs$.next({ node: 'other:1', legIds: new Set() });
    expect(await rings()).toBe(false);
    liveLegs$.next({ node: 'n:1', legIds: new Set() });
    expect(await rings()).toBe(true);
  });

  it('digit 1 rings only ONLINE members, then starts wrap-up for the one who answered', async () => {
    const { g } = await setup({ acwSeconds: 30 });
    await setStatus(fx.A, fx.A.agent1.id, 'ONLINE');
    await setStatus(fx.A, fx.A.agent2.id, 'BREAK');
    const uuid = randomUUID();
    const cmds = await inboundCall(eslPort, {
      dialed: '9001',
      tenant: fx.A.slug,
      uuid,
      afterBridge: 'hangup',
      reply: press('1', (c): Record<string, string> =>
        c.app === 'bridge' ? { variable_originate_disposition: 'SUCCESS', 'Other-Leg-Channel-Name': `sofia/internal/${fx.A.agent1.sipUser}@azidtalk.local` } : {},
      ),
    });
    const bridge = cmds.find((c) => c.app === 'bridge')!.arg;
    expect(bridge).toBe(
      `[azid_tenant_slug=${fx.A.slug},azid_call_id=${uuid},azid_sip_user=${fx.A.agent1.sipUser},leg_timeout=${g.ringTimeoutSec},call_timeout=${g.ringTimeoutSec}]` +
        `sofia/internal/${fx.A.agent1.sipUser}@azidtalk.local;fs_path=sip:10.0.10.10:5060`,
    );
    expect(apps(cmds)).not.toContain('record');
    expect(apps(cmds).at(-1)).toBe('bridge');
    expect(cmds).toContainEqual({ app: 'set', arg: 'hangup_after_bridge=true' });
    const p = JSON.parse((await redis.get(`presence:t:${fx.A.id}:u:${fx.A.agent1.id}`))!) as { status: string; afterCallWorkUntil: string };
    expect(p.status).toBe('WRAP_UP');
    expect(Date.parse(p.afterCallWorkUntil) - Date.now()).toBeGreaterThan(20_000);
    // Wrap-up agents are not rung; "done" makes them available again.
    expect(apps(await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug, reply: press('1') }))).not.toContain('bridge');
    const agent = await login(fx.A.agent1.email);
    await request(app.getHttpServer()).put('/agents/me/acw/complete').set('Authorization', `Bearer ${agent}`).expect(200);
    expect(apps(await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug, reply: press('1') }))).toContain('bridge');
  });

  it('wrap-up never overrides a Break chosen during the call, and Done does not end a Break', async () => {
    await setup({ acwSeconds: 30 });
    await setStatus(fx.A, fx.A.agent1.id, 'ONLINE');
    const cmds = await inboundCall(eslPort, {
      dialed: '9001',
      tenant: fx.A.slug,
      afterBridge: 'hangup',
      reply: async (c): Promise<Record<string, string>> => {
        if (c.app === 'play_and_get_digits') return { variable_azid_ivr_digit: '1' };
        if (c.app !== 'bridge') return {};
        await setStatus(fx.A, fx.A.agent1.id, 'BREAK'); // during the conversation
        return { variable_originate_disposition: 'SUCCESS', variable_dialed_user: fx.A.agent1.sipUser! };
      },
    });
    expect(apps(cmds)).toContain('bridge');
    const agent = await login(fx.A.agent1.email);
    const res = await request(app.getHttpServer()).put('/agents/me/acw/complete').set('Authorization', `Bearer ${agent}`).expect(200);
    expect((res.body as { status: string }).status).toBe('BREAK');
  });

  it('Longest Idle and Round Robin order the members and hunt one at a time', async () => {
    const { admin, g } = await setup({ strategy: 'LONGEST_IDLE' });
    await setStatus(fx.A, fx.A.agent1.id, 'ONLINE', 2_000);
    await setStatus(fx.A, fx.A.agent2.id, 'ONLINE', 1_000);
    const order = async () => {
      const cmds = await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug, reply: press('1') });
      const arg = cmds.find((c) => c.app === 'bridge')!.arg;
      expect(arg.split('|')).toHaveLength(2);
      return arg.split('|').map((l) => /azid_sip_user=([^,]+)/.exec(l)![1]);
    };
    expect(await order()).toEqual([fx.A.agent2.sipUser, fx.A.agent1.sipUser]);
    await call('patch', `/ring-groups/${g.id}`, admin, { strategy: 'ROUND_ROBIN' }).expect(200);
    const first = await order();
    expect(await order()).toEqual([...first].reverse());
    await redis.del(`ring_rr:g:${g.id}`);
  });

  it('nobody available falls through to voicemail, stored and announced to Supervisors and the recipient only', async () => {
    await setup({}, { recipientUserId: fx.A.agent1.id });
    const tokens = await Promise.all([fx.A.agent1, fx.A.agent2, fx.A.supervisor, fx.B.supervisor].map((u) => login(u.email)));
    const got = [0, 0, 0, 0];
    const socks: Socket[] = await Promise.all(
      tokens.map(
        (token, i) =>
          new Promise<Socket>((resolve, reject) => {
            const s = io(`${baseUrl}/realtime`, {
              transports: ['websocket'],
              reconnection: false,
              extraHeaders: { origin: TEST_WEB_ORIGIN, 'x-forwarded-for': `198.51.100.${210 + i}` },
              auth: { token },
            });
            s.on('voicemail.received', () => void got[i]!++);
            s.once('connect', () => resolve(s));
            s.once('connect_error', reject);
          }),
      ),
    );
    const cmds = await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug, reply: press('1') });
    await new Promise((r) => setTimeout(r, 300));
    for (const s of socks) s.close();
    expect(apps(cmds)).not.toContain('bridge');
    expect(cmds.find((c) => c.app === 'record')!.arg).toMatch(new RegExp(`^/var/lib/freeswitch/recordings/${fx.A.slug}/vm-[0-9a-f-]{36}\\.wav 10 `));
    expect(got).toEqual([1, 0, 1, 0]);
    expect(deleted).toHaveLength(1);

    const [a1, a2, sup, bSup] = tokens as [string, string, string, string];
    const list = (await call('get', '/voicemails', sup).expect(200)).body as VoicemailRecord[];
    expect(list).toMatchObject([{ didNumber: '9001', callerNumber: '15550100', recipientUserId: fx.A.agent1.id, listened: false }]);
    const id = list[0]!.id;
    expect([...stored.keys()]).toEqual([`${fx.A.id}/voicemails/${id}.wav`]);
    expect((await call('get', '/voicemails', a1).expect(200)).body).toHaveLength(1);
    expect((await call('get', '/voicemails', a2).expect(200)).body).toHaveLength(0);
    for (const t of [a2, bSup]) {
      await call('get', `/voicemails/${id}/audio`, t).expect(404);
      await call('patch', `/voicemails/${id}`, t, { listened: true }).expect(404);
    }
    await request(app.getHttpServer()).get(`/voicemails/${id}/audio`).expect(401);
    const audio = await call('get', `/voicemails/${id}/audio`, a1).expect(200);
    expect(audio.headers['content-type']).toContain('audio/wav');
    expect((await call('patch', `/voicemails/${id}`, a1, { listened: true }).expect(200)).body).toMatchObject({ listened: true });
  });

  it('a failed upload keeps the audio on FreeSWITCH and writes no row', async () => {
    const { admin } = await setup();
    failUpload = true;
    const cmds = await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug, reply: press('2') });
    expect(apps(cmds)).toContain('record');
    expect(deleted).toEqual([]);
    expect((await call('get', '/voicemails', admin).expect(200)).body).toEqual([]);
  });

  it('a recorded flow answers before recording and stores a recording only Supervisors can play', async () => {
    const { admin } = await setup({}, {}, { recordCalls: true });
    const uuid = randomUUID();
    const cmds = await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug, uuid, reply: press('2') });
    expect(apps(cmds).indexOf('answer')).toBeLessThan(apps(cmds).indexOf('record_session'));
    await expect
      .poll(async () => (await call('get', '/recordings', admin)).body as object[], { timeout: 5_000 })
      .toMatchObject([{ callUuid: uuid, destinationNumber: '9001', durationSec: 7 }]);
    const [rec] = (await call('get', '/recordings', admin)).body as { id: string }[];
    await call('get', `/recordings/${rec!.id}/audio`, admin).expect(200);
    await call('get', `/recordings/${rec!.id}/audio`, await login(fx.A.agent1.email)).expect(403);
    await call('get', `/recordings/${rec!.id}/audio`, await login(fx.B.admin.email)).expect(404);
  });

  it('a flow that loops forever is cut off (the API refuses to save one; the executor still limits hops)', async () => {
    const loop = {
      entryNodeId: 'entry',
      nodes: [
        { id: 'entry', type: 'ENTRY', position, data: {} },
        { id: 'p', type: 'PLAYBACK', position, data: { audioSource: MENU } },
      ],
      edges: [
        { id: '1', source: 'entry', target: 'p', condition: 'default' },
        { id: '2', source: 'p', target: 'p', condition: 'default' },
      ],
    };
    // Written past the API on purpose: a flow saved before the loop rule existed must still be cut off at run time.
    const flowId = randomUUID();
    await asOwner(owner, fx.A.id, (c) =>
      c.query(`INSERT INTO call_flows (id, tenant_id, name, flow_json, updated_at) VALUES ($1, $2, 'L', $3, now())`, [flowId, fx.A.id, JSON.stringify(loop)]),
    );
    await did(fx.A, '9001', flowId);
    const cmds = await inboundCall(eslPort, { dialed: '9001', tenant: fx.A.slug });
    expect(apps(cmds).filter((a) => a === 'playback').length).toBeLessThanOrEqual(32);
    expect(apps(cmds).at(-1)).toBe('hangup');
  });

  it('Sprint 6 versions: a loop is refused with its reason, every save is a version, and rollback makes a new version', async () => {
    const admin = await login(fx.A.admin.email);
    const g = await group(admin, [fx.A.agent1.id]);
    const loop = flow(g.id);
    loop.edges.push({ id: 'x', source: 'vm', target: 'menu', condition: 'default' });
    // (the executor also has a hop limit for flows written outside the API; see the loop test below)
    const bad = await call('post', '/call-flows', admin, { name: 'Loop', flowJson: loop }).expect(400);
    expect(bad.body).toMatchObject({ error: 'invalid_flow', issues: [expect.objectContaining({ code: 'loop' })] });

    const created = (await call('post', '/call-flows', admin, { name: 'Versioned', flowJson: flow(g.id) }).expect(201)).body as CallFlowRecord;
    const renamed = await call('patch', `/call-flows/${created.id}`, admin, { name: 'Renamed' }).expect(200);
    expect((renamed.body as CallFlowRecord).publishedVersion).toBe(1);
    await call('patch', `/call-flows/${created.id}`, admin, { flowJson: flow(g.id, { maxSeconds: 30 }) }).expect(200);

    const list = (await call('get', `/call-flows/${created.id}/versions`, admin).expect(200)).body as Array<{ version: number }>;
    expect(list.map((v) => v.version)).toEqual([2, 1]);

    await call('get', `/call-flows/${created.id}/versions`, await login(fx.A.agent1.email)).expect(403);
    await call('post', `/call-flows/${created.id}/versions/1/restore`, await login(fx.A.supervisor.email)).expect(403);
    const other = await login(fx.B.admin.email);
    await call('get', `/call-flows/${created.id}/versions`, other).expect(404);
    await call('post', `/call-flows/${created.id}/versions/1/restore`, other).expect(404);

    const restored = (await call('post', `/call-flows/${created.id}/versions/1/restore`, admin).expect(201)).body as CallFlowRecord;
    expect(restored.publishedVersion).toBe(3);
    expect(restored.flowJson).toEqual(flow(g.id));
    await call('post', `/call-flows/${created.id}/versions/99/restore`, admin).expect(404);
  });

  it('Sprint 7 wallboard: a call still ringing is counted live; answers and misses are counted; the goal is editable', async () => {
    const { admin, g } = await setup();
    await setStatus(fx.A, fx.A.agent1.id, 'ONLINE');
    const sup = await login(fx.A.supervisor.email);
    const metrics = async (token: string) => (await call('get', '/wallboard/metrics', token).expect(200)).body as Record<string, number | null>;
    expect(await metrics(sup)).toMatchObject({ waitingNow: 0, offeredToday: 0, slaPct: null });

    // A caller rings the group; the agent has not answered yet.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const ringing = inboundCall(eslPort, {
      dialed: '9001',
      tenant: fx.A.slug,
      reply: async (c): Promise<Record<string, string>> => {
        if (c.app === 'play_and_get_digits') return { variable_azid_ivr_digit: '1' };
        if (c.app !== 'bridge') return {};
        await held;
        return { variable_originate_disposition: 'SUCCESS', variable_dialed_user: fx.A.agent1.sipUser! };
      },
    });
    await expect.poll(async () => (await metrics(sup)).waitingNow, { timeout: 5_000 }).toBe(1);
    expect((await metrics(sup)).answeredToday).toBe(0);
    release();
    await ringing;
    await expect.poll(async () => (await metrics(sup)).answeredToday, { timeout: 5_000 }).toBe(1);
    const answered = await metrics(sup);
    expect(answered).toMatchObject({ waitingNow: 0, offeredToday: 1, abandonedToday: 0, slaPct: 100, abandonRatePct: 0 });

    // A call nobody answers goes on to voicemail and counts as unanswered.
    await inboundCall(eslPort, {
      dialed: '9001',
      tenant: fx.A.slug,
      reply: press('1', (c): Record<string, string> => (c.app === 'bridge' ? { variable_originate_disposition: 'NO_ANSWER' } : {})),
    });
    expect(await metrics(sup)).toMatchObject({ offeredToday: 2, unansweredToday: 1, answeredToday: 1, slaPct: 50 });

    // The goal is set per group and used for the next calls.
    await call('patch', `/ring-groups/${g.id}`, admin, { slaSeconds: 5 }).expect(200);
    const after = (await call('get', '/ring-groups', admin).expect(200)).body as Array<{ id: string; slaSeconds: number }>;
    expect(after.find((x) => x.id === g.id)?.slaSeconds).toBe(5);
    await call('patch', `/ring-groups/${g.id}`, admin, { slaSeconds: 2 }).expect(400);

    // Agents cannot read the wallboard; another tenant sees none of these numbers.
    await call('get', '/wallboard/metrics', await login(fx.A.agent1.email)).expect(403);
    expect((await metrics(await login(fx.B.admin.email))).offeredToday).toBe(0);
  });
});
