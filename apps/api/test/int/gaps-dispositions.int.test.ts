// QA gap tests for the disposition write (Sprint 8 tasks 8.6 and 8.7, vault 30 sections 2 and 4). Real HTTP, PostgreSQL
// with FORCE RLS and Redis. The callback queue is replaced by a scheduler that can be made to fail, so the rollback is
// tested for real. Covers: a failed queue write stores nothing (and the agent can record the call again), and two
// dispositions for one call posted at the same moment store exactly one row.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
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

describeRedis('gap: disposition writes are all-or-nothing and one per call (vault 30 D1, D5, section 4)', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let queueDown = false;
  const CAMP = randomUUID();

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { CALLBACK_SCHEDULER } = await import('../../src/modules/dispositions/disposition.ports.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CALLBACK_SCHEDULER)
      .useValue({
        schedule: () => {
          if (queueDown) return Promise.reject(new Error('queue write failed'));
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
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await clearFixtureRedisKeys(redis);
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    await asOwner(owner, fx.A.id, (c) =>
      c.query(`INSERT INTO campaigns (id, tenant_id, name, voicemail_audio, updated_at) VALUES ($1, $2, 'Q4', 'tone_stream://%(400,200,440)', now())`, [
        CAMP,
        fx.A.id,
      ]),
    );
    queueDown = false;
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
  const post = (token: string, body: object) =>
    request(app.getHttpServer()).post('/dispositions').set('Authorization', `Bearer ${token}`).send(body);
  let phoneSeq = 0;
  /**
   * A call to disposition. Its contact is a real campaign contact of the tenant: migration 20261204180000 adds the composite
   * foreign key (tenant_id, contact_id) -> campaign_contacts, so a random contact id is refused (404 not_found).
   */
  async function newCall(over: Record<string, unknown> = {}): Promise<Record<string, unknown> & { callUuid: string }> {
    const contactId = randomUUID();
    phoneSeq += 1;
    const phone = `+1555${String(100000 + phoneSeq).padStart(7, '0')}`;
    await asOwner(owner, fx.A.id, (c) =>
      c.query(`INSERT INTO campaign_contacts (id, tenant_id, campaign_id, phone) VALUES ($1, $2, $3, $4)`, [contactId, fx.A.id, CAMP, phone]),
    );
    return { callUuid: randomUUID(), campaignId: CAMP, contactId, disposition: 'SALE', ...over };
  }
  async function rowCount(callUuid: string): Promise<number> {
    return asOwner(owner, fx.A.id, async (c) => {
      const { rows } = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM call_dispositions WHERE call_uuid = $1', [callUuid]);
      return rows[0]!.n;
    });
  }

  it('a callback whose queue write fails is refused (503) and stores nothing, so the agent can record the call again', async () => {
    await asOwner(owner, fx.A.id, (c) => c.query(`UPDATE tenants SET timezone = 'America/New_York' WHERE id = $1`, [fx.A.id]));
    const agent = await login(fx.A.agent1.email);
    const b = await newCall({ disposition: 'CALLBACK', callbackAt: localIn('America/New_York', Date.now() + 2 * DAY) });

    queueDown = true;
    const failed = await post(agent, b);
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ error: 'unavailable' });
    expect(await rowCount(b.callUuid)).toBe(0);

    queueDown = false;
    expect((await post(agent, b)).status).toBe(201);
    expect(await rowCount(b.callUuid)).toBe(1);
  });

  it('two dispositions for one call posted at the same moment: exactly one is stored, the other is refused with 409', async () => {
    const a1 = await login(fx.A.agent1.email);
    const a2 = await login(fx.A.agent2.email);
    for (let round = 0; round < 5; round++) {
      const first = await newCall({ disposition: 'SALE' });
      const second = { ...first, disposition: 'NO_ANSWER' };
      const [r1, r2] = await Promise.all([post(a1, first), post(a2, second)]);
      expect([r1.status, r2.status].sort()).toEqual([201, 409]);
      expect(await rowCount(first.callUuid)).toBe(1);
    }
  });
});
