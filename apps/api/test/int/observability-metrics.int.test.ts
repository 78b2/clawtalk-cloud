// Spec 39 (Sprint 12 metrics): the outbox lag and the dialer queue depth are read from the real database and Redis at
// scrape time, and the HTTP counter sees real answers. The metrics listener itself is off here (METRICS_PORT unset).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { MetricsRegistry } from '../../src/common/observability/metrics.js';
import { OutboxLagCollector, DialerDepthCollector } from '../../src/common/observability/observability.collectors.js';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

describeRedis('Sprint 12 metrics read the real stores (spec 39)', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '0' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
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
  });

  it('the outbox lag is 0 with nothing waiting, and the age of the oldest unsent row when something waits', async () => {
    const lag = app.get(OutboxLagCollector);
    expect(await lag.lagSeconds(Date.now())).toBe(0);

    await asOwner(owner, fx.A.id, (c) =>
      c.query(`INSERT INTO cdr_outbox (tenant_id, cdr_id, payload, created_at) VALUES ($1, $2, '{}', now() - interval '90 seconds')`, [
        fx.A.id,
        randomUUID(),
      ]),
    );
    // The collector caches for 15 s, so the second read is taken past that window.
    const seconds = await lag.lagSeconds(Date.now() + 16_000);
    expect(seconds).toBeGreaterThanOrEqual(85);
    expect(seconds).toBeLessThan(600);
  });

  it('the dialer queue depth counts the contacts waiting in every running campaign queue', async () => {
    const depth = app.get(DialerDepthCollector);
    expect(await depth.depth()).toBe(0);

    const campaignA = randomUUID();
    const campaignB = randomUUID();
    await redis.zadd(`dialer:${fx.A.id}:${campaignA}`, 1, 'c1', 2, 'c2', 3, 'c3');
    await redis.zadd(`dialer:${fx.A.id}:${campaignB}`, 1, 'c9');
    await redis.sadd('dialer:campaigns', `${fx.A.id}:${campaignA}`, `${fx.A.id}:${campaignB}`);

    expect(await depth.depth()).toBe(4);
    await redis.del(`dialer:${fx.A.id}:${campaignA}`, `dialer:${fx.A.id}:${campaignB}`, 'dialer:campaigns');
  });

  it('the registry renders the gauges and the HTTP counter by route template and status', async () => {
    await request(app.getHttpServer()).get('/health');
    const text = await app.get(MetricsRegistry).render();

    expect(text).toContain('# TYPE azidtalk_outbox_lag_seconds gauge');
    expect(text).toContain('# TYPE azidtalk_dialer_queue_depth gauge');
    expect(text).toMatch(/azidtalk_http_requests_total\{route="\/health",status="(200|503)"\} 1/);
    // Nothing per tenant or per user ever becomes a label.
    expect(text).not.toContain(fx.A.id);
  });
});
