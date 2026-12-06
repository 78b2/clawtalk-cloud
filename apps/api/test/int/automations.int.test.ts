// Sprint 11 (tasks 11.1-11.3, 11.9 and the 6.8 allow-list): rules-only automations against the real app and database.
// The network is the only thing faked: DNS answers and the pinned transport. The policy in postWebhookSafely is real.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { Subject } from 'rxjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { CallEventSource, RoutingEventsBus, type CallEvent, type LiveLegs } from '../../src/common/contracts/index.js';
import { seedAuthFixtures, type AuthFixtures, type AuthTenantFixture } from '../helpers/auth-fixtures.js';
import { appPool, asOwner, expectSqlState, ownerPool, resetDb, type PgClient, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };
const HOOK = 'https://crm.example.test/hook';
const PUBLIC_ANSWER = { address: '93.184.216.34', family: 4 as const };

describeRedis('Sprint 11 automations', () => {
  const callEvents$ = new Subject<CallEvent>();
  const liveLegs$ = new Subject<LiveLegs>();
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let dnsAnswer: Array<{ address: string; family: 4 | 6 }> = [PUBLIC_ANSWER];
  let transportStatus = 200;
  let transportCalls: Array<{ protocol: string; hostname: string; port: number; path: string; address: string; family: number; body: string }> = [];

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { EslBridgeService } = await import('../../src/modules/telephony/esl/esl-bridge.service.js');
    const { WEBHOOK_SENDER } = await import('../../src/modules/webhooks/automation-dispatcher.service.js');
    const { postWebhookSafely } = await import('../../src/modules/webhooks/webhook-egress.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EslBridgeService)
      .useValue({ events$: callEvents$, liveLegs$, api: () => Promise.resolve(''), bgapi: () => Promise.resolve('') })
      .overrideProvider(CallEventSource)
      .useValue({ events$: callEvents$, liveLegs$ })
      // The real policy and the real pinned transport contract; only DNS and the socket are replaced.
      .overrideProvider(WEBHOOK_SENDER)
      .useValue((req: Parameters<typeof postWebhookSafely>[0]) =>
        postWebhookSafely(req, {
          resolve: () => Promise.resolve(dnsAnswer),
          transport: (p) => {
            transportCalls.push({ protocol: p.protocol, hostname: p.hostname, port: p.port, path: p.path, address: p.address, family: p.family, body: p.body });
            return Promise.resolve({ status: transportStatus });
          },
        }),
      )
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (redis) {
      await clearFixtureRedisKeys(redis).catch(() => undefined);
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    dnsAnswer = [PUBLIC_ANSWER];
    transportStatus = 200;
    transportCalls = [];
    await clearFixtureRedisKeys(redis);
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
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
  const call = (method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, token: string, body?: object) => {
    const r = request(app.getHttpServer())[method](path).set('Authorization', `Bearer ${token}`);
    return body ? r.send(body) : r;
  };
  const rule = (token: string, body: object, expected = 201) => call('post', '/automations', token, body).expect(expected);
  const hosts = (token: string, list: string[], expected = 200) => call('put', '/webhook-hosts', token, { hosts: list }).expect(expected);
  const hangupRule = (condition: object, action: object) => ({ name: 'R', trigger: 'call.hungup', condition, action });

  const hangup = (callId: string, over: { billsec?: number; answered?: boolean; leg?: 'A' | 'B'; caller?: string } = {}): CallEvent =>
    ({
      type: 'call.hungup',
      tenantId: fx.A.id,
      callId,
      legId: over.leg === 'B' ? randomUUID() : callId,
      leg: over.leg ?? 'A',
      sipUser: null,
      caller: over.caller ?? '15550100',
      destination: '9001',
      node: 'n:1',
      at: new Date(),
      cause: over.answered === false ? 'NO_ANSWER' : 'NORMAL_CLEARING',
      startedAt: new Date(Date.now() - 60_000),
      answeredAt: over.answered === false ? null : new Date(Date.now() - 50_000),
      endedAt: new Date(),
      billsec: over.billsec ?? 42,
    });

  /** Runs a query as the owner, inside tenant `t` (FORCE RLS applies to the owner too). */
  const inTenant = <T>(t: AuthTenantFixture, fn: (c: PgClient) => Promise<T>) => asOwner(owner, t.id, fn);
  const tasksOf = (t: AuthTenantFixture) =>
    inTenant(t, async (c) => (await c.query<{ title: string; call_uuid: string | null }>('SELECT title, call_uuid FROM automation_tasks ORDER BY created_at')).rows);
  const runsOf = (t: AuthTenantFixture) =>
    inTenant(t, async (c) => (await c.query<{ outcome: string; reason: string | null }>('SELECT outcome, reason FROM automation_runs ORDER BY created_at')).rows);

  it('RBAC: Agents get 403 on every automation route, Supervisors read, only Admins write', async () => {
    const agent = await login(fx.A.agent1.email);
    const sup = await login(fx.A.supervisor.email);
    for (const path of ['/automations', '/webhook-hosts', '/automation-tasks']) {
      await call('get', path, agent).expect(403);
      await call('get', path, sup).expect(200);
      await request(app.getHttpServer()).get(path).expect(401);
    }
    const body = hangupRule({ type: 'duration_over', seconds: 1 }, { type: 'create_task', title: 'x' });
    await rule(agent, body, 403);
    await rule(sup, body, 403);
    await hosts(agent, ['crm.example.test'], 403);
    await hosts(sup, ['crm.example.test'], 403);
    const admin = await login(fx.A.admin.email);
    const made = (await rule(admin, body)).body as { id: string };
    await call('patch', `/automations/${made.id}`, sup, { enabled: false }).expect(403);
    await call('delete', `/automations/${made.id}`, sup).expect(403);
  });

  it('the allow-list is empty by default and an Admin replaces it as a whole, normalised', async () => {
    const admin = await login(fx.A.admin.email);
    expect((await call('get', '/webhook-hosts', admin).expect(200)).body).toEqual({ hosts: [] });
    const put = await hosts(admin, ['CRM.Example.Test.', 'hooks.example.test', 'crm.example.test']);
    expect(put.body).toEqual({ hosts: ['crm.example.test', 'hooks.example.test'] });
    await hosts(admin, ['only.example.test']);
    expect((await call('get', '/webhook-hosts', admin).expect(200)).body).toEqual({ hosts: ['only.example.test'] });
  });

  it.each([
    ['an IP literal', ['10.0.0.1']],
    ['a wildcard', ['*.example.test']],
    ['a URL', ['https://crm.example.test']],
    ['a single label', ['localhost']],
    ['more than 50 hosts', Array.from({ length: 51 }, (_, i) => `h${i}.example.test`)],
  ])('refuses an allow-list with %s', async (_label, list) => {
    const admin = await login(fx.A.admin.email);
    await hosts(admin, list, 400);
    expect((await call('get', '/webhook-hosts', admin).expect(200)).body).toEqual({ hosts: [] });
  });

  it('a webhook action is refused unless its host is allow-listed and it is https on the default port', async () => {
    const admin = await login(fx.A.admin.email);
    const action = (url: string) => ({ type: 'send_webhook', url });
    const body = (url: string) => hangupRule({ type: 'duration_over', seconds: 0 }, action(url));
    await rule(admin, body(HOOK), 400); // allow-list empty
    await hosts(admin, ['crm.example.test']);
    await rule(admin, body(HOOK));
    await rule(admin, body('http://crm.example.test/hook'), 400); // plain http outside development
    await rule(admin, body('https://crm.example.test:8443/hook'), 400);
    await rule(admin, body('https://93.184.216.34/hook'), 400);
    await rule(admin, body('https://other.example.test/hook'), 400);
    await rule(admin, body('https://user:pw@crm.example.test/hook'), 400);
  });

  it('closed lists: a bad trigger, condition or duration, and a disposition on a voicemail, are refused', async () => {
    const admin = await login(fx.A.admin.email);
    const task = { type: 'create_task', title: 'Call' };
    await rule(admin, { name: 'x', trigger: 'call.completed', condition: { type: 'duration_over', seconds: 1 }, action: task }, 400);
    await rule(admin, hangupRule({ type: 'duration_over', seconds: -5 }, task), 400);
    await rule(admin, hangupRule({ type: 'duration_over', seconds: 86401 }, task), 400);
    await rule(admin, hangupRule({ type: 'disposition_equals', disposition: 'SALE' }, task), 400);
    await rule(admin, { name: 'VM', trigger: 'voicemail.received', condition: { type: 'disposition_equals', disposition: 'ANSWERED' }, action: task }, 400);
    expect((await call('get', '/automations', admin).expect(200)).body).toEqual([]);
  });

  it('a hangup fires a create_task rule once per call, keyed on the channel UUID, and never for a B leg', async () => {
    const admin = await login(fx.A.admin.email);
    await rule(admin, hangupRule({ type: 'disposition_equals', disposition: 'ANSWERED' }, { type: 'create_task', title: 'Call back' }));
    const c1 = randomUUID();
    const c2 = randomUUID();
    callEvents$.next(hangup(c1));
    await expect.poll(() => tasksOf(fx.A).then((t) => t.length), { timeout: 5_000 }).toBe(1);
    expect(await tasksOf(fx.A)).toEqual([{ title: 'Call back', call_uuid: c1 }]);

    // The same hangup again (an ESL reconnect replays it), twice at once: still one task and one run.
    callEvents$.next(hangup(c1));
    callEvents$.next(hangup(c1));
    callEvents$.next(hangup(c2, { answered: false })); // not answered: not ANSWERED
    callEvents$.next(hangup(randomUUID(), { leg: 'B' })); // the other leg of a call is not the call
    callEvents$.next(hangup(c2, { answered: true }));
    await expect.poll(() => tasksOf(fx.A).then((t) => t.length), { timeout: 5_000 }).toBe(2);
    await new Promise((r) => setTimeout(r, 300));
    expect((await tasksOf(fx.A)).map((t) => t.call_uuid)).toEqual([c1, c2]);
    expect(await runsOf(fx.A)).toEqual([
      { outcome: 'SUCCESS', reason: null },
      { outcome: 'SUCCESS', reason: null },
    ]);
  });

  it('duration_over fires only above the threshold; a voicemail fires its own rule with the voicemail length', async () => {
    const admin = await login(fx.A.admin.email);
    await rule(admin, hangupRule({ type: 'duration_over', seconds: 30 }, { type: 'create_task', title: 'Long call' }));
    await rule(admin, { name: 'VM', trigger: 'voicemail.received', condition: { type: 'duration_over', seconds: 5 }, action: { type: 'create_task', title: 'Listen' } });
    callEvents$.next(hangup(randomUUID(), { billsec: 30 }));
    const long = randomUUID();
    callEvents$.next(hangup(long, { billsec: 31 }));
    const vmCall = randomUUID();
    app.get(RoutingEventsBus).publishVoicemail({
      tenantId: fx.A.id,
      voicemail: {
        id: randomUUID(),
        callUuid: vmCall,
        didNumber: '9001',
        callerNumber: '15550100',
        recipientUserId: null,
        durationSec: 9,
        listened: false,
        createdAt: new Date().toISOString(),
      },
    });
    await expect.poll(() => tasksOf(fx.A).then((t) => t.length), { timeout: 5_000 }).toBe(2);
    // Two events in flight at once: compare as a set, not in arrival order.
    const got = (await tasksOf(fx.A)).map((t) => `${t.title}|${t.call_uuid}`).sort();
    expect(got).toEqual([`Listen|${vmCall}`, `Long call|${long}`].sort());
  });

  it('a disabled rule does not fire', async () => {
    const admin = await login(fx.A.admin.email);
    const made = (await rule(admin, hangupRule({ type: 'duration_over', seconds: 0 }, { type: 'create_task', title: 'x' }))).body as { id: string };
    await call('patch', `/automations/${made.id}`, admin, { enabled: false }).expect(200);
    callEvents$.next(hangup(randomUUID()));
    await new Promise((r) => setTimeout(r, 400));
    expect(await tasksOf(fx.A)).toEqual([]);
  });

  it('a webhook action sends the event as JSON through the pinned client, with no caller number', async () => {
    const admin = await login(fx.A.admin.email);
    await hosts(admin, ['crm.example.test']);
    await rule(admin, hangupRule({ type: 'duration_over', seconds: 0 }, { type: 'send_webhook', url: HOOK }));
    const c = randomUUID();
    callEvents$.next(hangup(c, { billsec: 12, caller: '15550199' }));
    await expect.poll(() => transportCalls.length, { timeout: 5_000 }).toBe(1);
    const sent = transportCalls[0]!;
    expect(sent).toMatchObject({ protocol: 'https:', hostname: 'crm.example.test', port: 443, path: '/hook', address: PUBLIC_ANSWER.address, family: 4 });
    const body = JSON.parse(sent.body) as Record<string, unknown>;
    expect(body).toMatchObject({ event: 'call.hungup', tenantSlug: fx.A.slug, callUuid: c, durationSec: 12, disposition: 'ANSWERED', voicemailId: null });
    expect(typeof body.occurredAt).toBe('string');
    expect(sent.body).not.toContain('15550199');
    await expect.poll(() => runsOf(fx.A).then((r) => r[0]?.outcome), { timeout: 5_000 }).toBe('SUCCESS');
  });

  it('a non-2xx answer is recorded as an error; a host that left the allow-list is refused and nothing is sent', async () => {
    const admin = await login(fx.A.admin.email);
    await hosts(admin, ['crm.example.test']);
    await rule(admin, hangupRule({ type: 'duration_over', seconds: 0 }, { type: 'send_webhook', url: HOOK }));
    transportStatus = 500;
    callEvents$.next(hangup(randomUUID()));
    await expect.poll(() => runsOf(fx.A).then((r) => r[0]?.outcome), { timeout: 5_000 }).toBe('ERROR');
    expect(await runsOf(fx.A)).toEqual([{ outcome: 'ERROR', reason: 'status' }]);

    await hosts(admin, []);
    transportCalls = [];
    callEvents$.next(hangup(randomUUID()));
    await expect.poll(() => runsOf(fx.A).then((r) => r[1]?.reason ?? null), { timeout: 5_000 }).toBe('host_not_allowed');
    expect(await runsOf(fx.A)).toEqual([
      { outcome: 'ERROR', reason: 'status' },
      { outcome: 'ERROR', reason: 'host_not_allowed' },
    ]);
    expect(transportCalls).toEqual([]);
  });

  it('a webhook that resolves to the metadata address is refused and never connects', async () => {
    const admin = await login(fx.A.admin.email);
    await hosts(admin, ['crm.example.test']);
    await rule(admin, hangupRule({ type: 'duration_over', seconds: 0 }, { type: 'send_webhook', url: HOOK }));
    dnsAnswer = [{ address: '169.254.169.254', family: 4 }];
    callEvents$.next(hangup(randomUUID()));
    await expect.poll(() => runsOf(fx.A).then((r) => r[0]?.outcome), { timeout: 5_000 }).toBe('ERROR');
    expect(await runsOf(fx.A)).toEqual([{ outcome: 'ERROR', reason: 'blocked_address' }]);
    expect(transportCalls).toEqual([]);
  });

  it("a tenant sees and changes only its own rules, allow-list and tasks", async () => {
    const admin = await login(fx.A.admin.email);
    const other = await login(fx.B.admin.email);
    await hosts(admin, ['crm.example.test']);
    const made = (await rule(admin, hangupRule({ type: 'duration_over', seconds: 0 }, { type: 'create_task', title: 'A only' }))).body as { id: string };
    callEvents$.next(hangup(randomUUID()));
    await expect.poll(() => tasksOf(fx.A).then((t) => t.length), { timeout: 5_000 }).toBe(1);

    for (const path of ['/automations', '/webhook-hosts', '/automation-tasks']) {
      const body = (await call('get', path, other).expect(200)).body as unknown;
      expect(JSON.stringify(body)).not.toContain('A only');
      expect(JSON.stringify(body)).not.toContain('crm.example.test');
    }
    await call('patch', `/automations/${made.id}`, other, { enabled: false }).expect(404);
    await call('delete', `/automations/${made.id}`, other).expect(404);
    await hosts(other, []);
    expect((await call('get', '/webhook-hosts', admin).expect(200)).body).toEqual({ hosts: ['crm.example.test'] });
    expect((await call('get', '/automations', admin).expect(200)).body).toHaveLength(1);
    await call('patch', '/automations/not-a-uuid', admin, { enabled: false }).expect(404);
  });

  it('RLS: a rule row is invisible to another tenant and to no tenant, and cannot be written for another tenant', async () => {
    await inTenant(fx.A, (c) =>
      c.query(
        `INSERT INTO automation_rules (tenant_id, name, trigger, condition_type, condition_seconds, action_type, action_title, updated_at)
         VALUES ($1, 'A rule', 'call.hungup', 'duration_over', 1, 'create_task', 'x', now())`,
        [fx.A.id],
      ),
    );
    const pool = appPool();
    const client = await pool.connect();
    try {
      const asTenant = async (tenantId: string | null, sql: string, params: unknown[] = []) => {
        await client.query('BEGIN');
        try {
          if (tenantId !== null) await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
          return await client.query(sql, params);
        } finally {
          await client.query('ROLLBACK');
        }
      };
      expect((await asTenant(fx.B.id, 'SELECT count(*)::int AS n FROM automation_rules')).rows[0]).toEqual({ n: 0 });
      expect((await asTenant(null, 'SELECT count(*)::int AS n FROM automation_rules')).rows[0]).toEqual({ n: 0 });
      expect((await asTenant(fx.A.id, 'SELECT count(*)::int AS n FROM automation_rules')).rows[0]).toEqual({ n: 1 });
      await expectSqlState(
        asTenant(
          fx.B.id,
          `INSERT INTO automation_rules (tenant_id, name, trigger, condition_type, condition_seconds, action_type, action_title, updated_at)
           VALUES ($1, 'planted', 'call.hungup', 'duration_over', 1, 'create_task', 'x', now())`,
          [fx.A.id],
        ),
        '42501',
      );
    } finally {
      client.release();
      await pool.end();
    }
  });

  it('the database refuses a row that the closed lists do not allow, even when written directly', async () => {
    await expectSqlState(
      inTenant(fx.A, (c) =>
        c.query(
          `INSERT INTO automation_rules (tenant_id, name, trigger, condition_type, condition_seconds, action_type, action_title, updated_at)
           VALUES ($1, 'bad', 'call.completed', 'duration_over', 1, 'create_task', 'x', now())`,
          [fx.A.id],
        ),
      ),
      '23514',
    );
    await expectSqlState(
      inTenant(fx.A, (c) =>
        c.query(
          `INSERT INTO webhook_allowed_hosts (tenant_id, host) VALUES ($1, '10.0.0.1')`,
          [fx.A.id],
        ),
      ),
      '23514',
    );
  });
});
