// Sprint 8 (8.6-8.8): dispositions, callbacks and campaign analytics against PostgreSQL (FORCE RLS) and Redis.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { CampaignAnalytics, DispositionRecord } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { seedAuthFixtures, type AuthFixtures, type AuthTenantFixture } from '../helpers/auth-fixtures.js';
import { appPool, asOwner, expectSqlState, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The local wall-clock time (`YYYY-MM-DDTHH:mm`) of `ms` in `timeZone`, computed independently of the API. */
function localIn(timeZone: string, ms: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

describeRedis('Sprint 8 dispositions, callbacks and analytics', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let dncCalls: Array<{ tenantId: string; campaignId: string; contactId: string }> = [];
  let dncUp = true;
  let queueKeys: string[] = [];
  const CAMP = randomUUID();
  const OTHER_CAMP = randomUUID();
  // A disposition references a contact of its own campaign (composite FK to campaign_contacts), so the tests draw
  // contacts from these seeded pools instead of random ids.
  const contactPools = new Map<string, string[]>();
  let phoneSeq = 0;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { CAMPAIGN_DNC_PORT } = await import('../../src/modules/dispositions/disposition.ports.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CAMPAIGN_DNC_PORT)
      .useValue({
        addToDnc: (_tx: unknown, scope: { tenantId: string; campaignId: string; contactId: string }) => {
          if (!dncUp) return Promise.reject(new Error('dnc store down'));
          dncCalls.push(scope);
          return Promise.resolve();
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (redis) {
      await clearFixtureRedisKeys(redis).catch(() => undefined);
      if (queueKeys.length) await redis.del(...queueKeys).catch(() => undefined);
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await clearFixtureRedisKeys(redis);
    if (queueKeys.length) await redis.del(...queueKeys);
    queueKeys = [];
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    // Campaigns are tenant rows: a disposition references (tenant_id, campaign_id) of its own tenant only.
    await asOwner(owner, fx.A.id, (c) =>
      c.query(
        `INSERT INTO campaigns (id, tenant_id, name, voicemail_audio, updated_at)
         VALUES ($1, $3, 'Q4', 'tone_stream://%(400,200,440)', now()), ($2, $3, 'Other', 'tone_stream://%(400,200,440)', now())`,
        [CAMP, OTHER_CAMP, fx.A.id],
      ),
    );
    contactPools.clear();
    await seedContacts(fx.A.id, CAMP);
    await seedContacts(fx.A.id, OTHER_CAMP);
    dncCalls = [];
    dncUp = true;
  });

  let ip = 1;
  async function login(email: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .set({ Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1', 'x-forwarded-for': `198.51.100.${(ip++ % 200) + 1}` })
      .send({ email, password: fx.password });
    expect(res.status, res.text).toBe(200);
    return (res.body as { accessToken: string }).accessToken;
  }
  const call = (method: 'get' | 'post', path: string, token: string | null, body?: object) => {
    const r = request(app.getHttpServer())[method](path);
    const authed = token ? r.set('Authorization', `Bearer ${token}`) : r;
    return body ? authed.send(body) : authed;
  };
  const takeContact = (campaignId: string): string => contactPools.get(campaignId)?.shift() ?? randomUUID();
  const body = (over: Record<string, unknown> = {}) => {
    const campaignId = (over.campaignId as string | undefined) ?? CAMP;
    return {
      callUuid: randomUUID(),
      campaignId,
      contactId: (over.contactId as string | undefined) ?? takeContact(campaignId),
      disposition: 'SALE',
      ...over,
    };
  };
  const analytics = async (token: string, campaignId = CAMP) =>
    (await call('get', `/dispositions/campaigns/${campaignId}/analytics`, token).expect(200)).body as CampaignAnalytics;
  async function seedContacts(tenantId: string, campaignId: string, n = 50): Promise<void> {
    const ids = Array.from({ length: n }, () => randomUUID());
    const phones = ids.map(() => `+1555${String(++phoneSeq).padStart(7, '0')}`);
    await asOwner(owner, tenantId, (c) =>
      c.query(
        `INSERT INTO campaign_contacts (id, tenant_id, campaign_id, phone)
         SELECT unnest($1::uuid[]), $2, $3, unnest($4::text[])`,
        [ids, tenantId, campaignId, phones],
      ),
    );
    contactPools.set(campaignId, [...(contactPools.get(campaignId) ?? []), ...ids]);
  }
  async function setTimeZone(t: AuthTenantFixture, tz: string): Promise<void> {
    await asOwner(owner, t.id, (c) => c.query('UPDATE tenants SET timezone = $2 WHERE id = $1', [t.id, tz]));
  }
  async function rowCount(callUuid: string): Promise<number> {
    return asOwner(owner, fx.A.id, async (c) => {
      const { rows } = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM call_dispositions WHERE call_uuid = $1', [callUuid]);
      return rows[0]!.n;
    });
  }

  it('RBAC: any signed-in user records a disposition; only Supervisors and above read analytics', async () => {
    const agent = await login(fx.A.agent1.email);
    const sup = await login(fx.A.supervisor.email);
    const admin = await login(fx.A.admin.email);
    for (const token of [agent, sup, admin]) await call('post', '/dispositions', token, body()).expect(201);
    await call('post', '/dispositions', null, body()).expect(401);

    await call('get', `/dispositions/campaigns/${CAMP}/analytics`, agent).expect(403);
    await call('get', `/dispositions/campaigns/${CAMP}/analytics`, sup).expect(200);
    await call('get', `/dispositions/campaigns/${CAMP}/analytics`, admin).expect(200);
    await call('get', `/dispositions/campaigns/${CAMP}/analytics`, null).expect(401);
  });

  it('the disposition is a closed enum; unknown fields and malformed ids are refused', async () => {
    const agent = await login(fx.A.agent1.email);
    for (const bad of [
      body({ disposition: 'sale' }),
      body({ disposition: 'DNC_SUPPRESSED' }),
      body({ disposition: undefined }),
      body({ callUuid: 'not-a-uuid' }),
      body({ campaignId: 'x' }),
      body({ notes: 'free text is not stored here' }),
      body({ tenantId: fx.B.id }),
    ]) {
      await call('post', '/dispositions', agent, bad).expect(400);
    }
    expect(await call('get', '/dispositions/campaigns/not-a-uuid/analytics', await login(fx.A.supervisor.email))).toMatchObject({
      status: 404,
    });
  });

  it('a call is dispositioned once: the stored record carries the agent, the call and the contact', async () => {
    const agent = await login(fx.A.agent1.email);
    const b = body();
    const rec = (await call('post', '/dispositions', agent, b).expect(201)).body as DispositionRecord;
    expect(rec).toMatchObject({
      callUuid: b.callUuid,
      campaignId: CAMP,
      contactId: b.contactId,
      agentUserId: fx.A.agent1.id,
      disposition: 'SALE',
      callbackAt: null,
    });
    expect(await rowCount(b.callUuid)).toBe(1);
    const again = await call('post', '/dispositions', await login(fx.A.agent2.email), { ...b, disposition: 'NO_ANSWER' });
    expect(again.status).toBe(409);
    expect(await rowCount(b.callUuid)).toBe(1);
  });

  it('a callback needs a time and other dispositions refuse one', async () => {
    const agent = await login(fx.A.agent1.email);
    await call('post', '/dispositions', agent, body({ disposition: 'CALLBACK' })).expect(400);
    await call('post', '/dispositions', agent, body({ disposition: 'SALE', callbackAt: localIn('UTC', Date.now() + DAY) })).expect(400);
  });

  it('a callback time is checked in the tenant time zone: past, beyond 30 days and malformed are refused', async () => {
    await setTimeZone(fx.A, 'America/New_York');
    const agent = await login(fx.A.agent1.email);
    const now = Date.now();
    const cb = (callbackAt: string) => call('post', '/dispositions', agent, body({ disposition: 'CALLBACK', callbackAt }));

    expect((await cb(localIn('America/New_York', now - 2 * DAY)).expect(400)).body).toEqual({ error: 'callback_in_past' });
    expect((await cb(localIn('America/New_York', now + 40 * DAY)).expect(400)).body).toEqual({ error: 'callback_too_far' });
    expect((await cb('2026-12-03 10:00').expect(400)).body).toEqual({ error: 'callback_format' });
    expect((await cb(`${localIn('America/New_York', now + 2 * DAY)}Z`).expect(400)).body).toEqual({ error: 'callback_format' });
    // A spring-forward gap in the tenant zone: 2027-03-14 02:30 does not exist in New York.
    expect((await cb('2027-03-14T02:30').expect(400)).body).toEqual({ error: 'callback_nonexistent_time' });
  });

  it('a valid callback is stored in UTC and scheduled at its epoch-ms score in the dialer queue dialer:<tenant>:<campaign>', async () => {
    await setTimeZone(fx.A, 'America/New_York');
    const agent = await login(fx.A.agent1.email);
    const target = Math.floor((Date.now() + 2 * DAY) / MINUTE) * MINUTE;
    const b = body({ disposition: 'CALLBACK', callbackAt: localIn('America/New_York', target) });
    const rec = (await call('post', '/dispositions', agent, b).expect(201)).body as DispositionRecord;
    expect(rec.callbackAt).toBe(new Date(target).toISOString());

    const key = `dialer:${fx.A.id}:${CAMP}`;
    queueKeys.push(key);
    expect(await redis.zscore(key, b.contactId)).toBe(String(target));
  });

  it('DNC adds the contact to the campaign DNC list in the same transaction; no list, no disposition', async () => {
    const agent = await login(fx.A.agent1.email);
    const ok = body({ disposition: 'DNC' });
    await call('post', '/dispositions', agent, ok).expect(201);
    expect(dncCalls).toEqual([{ tenantId: fx.A.id, campaignId: CAMP, contactId: ok.contactId }]);

    dncUp = false;
    const failed = body({ disposition: 'DNC' });
    const res = await call('post', '/dispositions', agent, failed);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'unavailable' });
    expect(await rowCount(failed.callUuid)).toBe(0);
  });

  it('analytics match the hand count on a seeded set, and count only the requested campaign', async () => {
    await setTimeZone(fx.A, 'America/New_York');
    const a1 = await login(fx.A.agent1.email);
    const a2 = await login(fx.A.agent2.email);
    const sup = await login(fx.A.supervisor.email);
    // Four contacts. k1: NO_ANSWER then SALE (both by agent1). k2: NO_ANSWER (agent2). k3: CALLBACK (agent2). k4: DNC (supervisor).
    const k1 = takeContact(CAMP);
    const k2 = takeContact(CAMP);
    const k3 = takeContact(CAMP);
    const k4 = takeContact(CAMP);
    await call('post', '/dispositions', a1, body({ contactId: k1, disposition: 'NO_ANSWER' })).expect(201);
    await call('post', '/dispositions', a1, body({ contactId: k1, disposition: 'SALE' })).expect(201);
    await call('post', '/dispositions', a2, body({ contactId: k2, disposition: 'NO_ANSWER' })).expect(201);
    await call(
      'post',
      '/dispositions',
      a2,
      body({ contactId: k3, disposition: 'CALLBACK', callbackAt: localIn('America/New_York', Date.now() + DAY) }),
    ).expect(201);
    await call('post', '/dispositions', sup, body({ contactId: k4, disposition: 'DNC' })).expect(201);
    // Another campaign of the same tenant: must not count.
    await call('post', '/dispositions', a1, body({ campaignId: OTHER_CAMP, disposition: 'SALE' })).expect(201);

    // Five calls, three connected (SALE, CALLBACK, DNC); four contacts attempted, three reached.
    const out = await analytics(sup);
    expect(out).toMatchObject({
      campaignId: CAMP,
      contactsAttempted: 4,
      contactsReached: 3,
      contactRatePct: 75,
      callsPlaced: 5,
      callsConnected: 3,
      connectionRatePct: 60,
      dispositions: { SALE: 1, INTERESTED: 0, CALLBACK: 1, NOT_INTERESTED: 0, DNC: 1, NO_ANSWER: 2 },
    });
    const byId = new Map(out.agents.map((x) => [x.agentUserId, x]));
    expect(out.agents.map((x) => x.calls)).toEqual([2, 2, 1]);
    expect(byId.get(fx.A.agent1.id)).toMatchObject({
      calls: 2,
      dispositions: { SALE: 1, NO_ANSWER: 1, CALLBACK: 0, DNC: 0, INTERESTED: 0, NOT_INTERESTED: 0 },
    });
    expect(byId.get(fx.A.agent2.id)).toMatchObject({
      calls: 2,
      dispositions: { CALLBACK: 1, NO_ANSWER: 1, SALE: 0, DNC: 0, INTERESTED: 0, NOT_INTERESTED: 0 },
    });
    expect(byId.get(fx.A.supervisor.id)).toMatchObject({
      calls: 1,
      dispositions: { DNC: 1, SALE: 0, CALLBACK: 0, NO_ANSWER: 0, INTERESTED: 0, NOT_INTERESTED: 0 },
    });

    // Another tenant sees none of these numbers and cannot change them.
    const bSup = await login(fx.B.supervisor.email);
    expect(await analytics(bSup)).toMatchObject({ contactsAttempted: 0, callsPlaced: 0, contactRatePct: null, agents: [] });
    expect((await analytics(sup, OTHER_CAMP)).callsPlaced).toBe(1);
  });

  it("a tenant cannot disposition a call against another tenant's campaign; an unknown campaign is a 404", async () => {
    const bAgent = await login(fx.B.agent1.email);
    await call('post', '/dispositions', bAgent, body({ campaignId: CAMP })).expect(404);
    await call('post', '/dispositions', bAgent, body({ campaignId: randomUUID() })).expect(404);
    expect(await analytics(await login(fx.A.supervisor.email))).toMatchObject({ callsPlaced: 0 });
    const bCamp = randomUUID();
    await asOwner(owner, fx.B.id, (c) =>
      c.query(
        `INSERT INTO campaigns (id, tenant_id, name, voicemail_audio, updated_at) VALUES ($1, $2, 'B', 'tone_stream://%(400,200,440)', now())`,
        [bCamp, fx.B.id],
      ),
    );
    await seedContacts(fx.B.id, bCamp);
    await call('post', '/dispositions', bAgent, body({ campaignId: bCamp })).expect(201);
    expect(await analytics(await login(fx.A.supervisor.email))).toMatchObject({ callsPlaced: 0 });
  });

  it('RLS: under another tenant, dispositions are invisible and cannot be inserted, updated or deleted', async () => {
    const a1 = await login(fx.A.agent1.email);
    const b = body();
    await call('post', '/dispositions', a1, b).expect(201);

    const app = appPool();
    try {
      const asTenant = async <T>(tenantId: string, fn: (c: import('pg').PoolClient) => Promise<T>): Promise<T> => {
        const c = await app.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
          const out = await fn(c);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw e;
        } finally {
          c.release();
        }
      };
      expect(await asTenant(fx.A.id, (c) => c.query('SELECT count(*)::int AS n FROM call_dispositions').then((r) => r.rows[0]!.n))).toBe(1);
      expect(await asTenant(fx.B.id, (c) => c.query('SELECT count(*)::int AS n FROM call_dispositions').then((r) => r.rows[0]!.n))).toBe(0);
      await expectSqlState(
        asTenant(fx.B.id, (c) =>
          c.query(
            `INSERT INTO call_dispositions (tenant_id, call_uuid, campaign_id, contact_id, agent_user_id, disposition)
             VALUES ($1, $2, $3, $4, $5, 'SALE')`,
            [fx.A.id, randomUUID(), CAMP, randomUUID(), fx.A.agent1.id],
          ),
        ),
        '42501',
      );
      // Append-only: the application role has no UPDATE or DELETE on the table.
      await expectSqlState(
        asTenant(fx.A.id, (c) => c.query('DELETE FROM call_dispositions')),
        '42501',
      );
      await expectSqlState(
        asTenant(fx.A.id, (c) => c.query(`UPDATE call_dispositions SET disposition = 'DNC'`)),
        '42501',
      );
    } finally {
      await app.end();
    }
  });
});
