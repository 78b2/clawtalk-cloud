// Spec 21 §6, D1–D5 & §11.2 — Authenticated `GET /telephony/credentials` (I).
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import {
  REDIS_API_PASSWORD,
  REDIS_URL,
  TEST_SIP_TTL_SECONDS,
  TEST_TURN_TTL_DISTINCT_SECONDS,
  TEST_WEB_ORIGIN,
  applyApiTestEnv,
  describeRedis,
} from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };

// `rl:*` and the fixtures' EXACT revocation keys only (never a `revoked:` pattern: see helpers/redis-keys.ts).
const clearRedisKeys = clearFixtureRedisKeys;

describeRedis('3 GET /telephony/credentials', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearRedisKeys(redis);

    // A TURN TTL distinct from the SIP TTL, so the shape test can show the two are independent (D5).
    applyApiTestEnv({ REDIS_URL, TURN_CREDENTIAL_TTL_SECONDS: TEST_TURN_TTL_DISTINCT_SECONDS });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (redis) {
      await clearRedisKeys(redis).catch(() => undefined);
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await clearRedisKeys(redis);
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
  });

  async function loginAs(email: string) {
    const r = await request(app.getHttpServer()).post('/auth/login').set(CSRF).send({ email, password: fx.password });
    expect(r.status, r.text).toBe(200);
    const rawSetCookie = r.headers['set-cookie'];
    const cookies = Array.isArray(rawSetCookie) ? rawSetCookie : rawSetCookie ? [rawSetCookie] : [];
    return {
      accessToken: r.body.accessToken as string,
      cookies,
    };
  }

  it('returns the exact shape, Cache-Control: no-store, independent SIP/TURN TTLs, and tenant-scoped sip_user', async () => {
    const { accessToken } = await loginAs(fx.A.agent1.email);
    const res = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${accessToken}`);
    expect(res.status, res.text).toBe(200);
    expect(String(res.headers['cache-control'] ?? '')).toMatch(/\bno-store\b/);
    const credBody = res.body as { sip: { username: string }; turn: { username: string }; ttlSeconds: number };
    expect(Object.keys(credBody).sort()).toEqual(['expiresAt', 'refreshAt', 'sip', 'ttlSeconds', 'turn', 'turnExpiresAt']);
    expect(credBody.sip.username).toMatch(/^\d+:devtest-1001$/);
    expect(credBody.turn.username).toMatch(/^\d+:devtest-1001$/);
    expect(credBody.ttlSeconds).toBe(Number(TEST_SIP_TTL_SECONDS));
    const sipExp = Number(credBody.sip.username.split(':')[0]);
    const turnExp = Number(credBody.turn.username.split(':')[0]);
    // D5 independence: this app runs with a TURN TTL (7200) distinct from the SIP TTL (3600), see beforeAll.
    const gap = Number(TEST_TURN_TTL_DISTINCT_SECONDS) - Number(TEST_SIP_TTL_SECONDS);
    expect(gap).not.toBe(0);
    expect(turnExp - sipExp).toBeGreaterThanOrEqual(gap - 5);
    expect(turnExp - sipExp).toBeLessThanOrEqual(gap + 5);

    const other = await loginAs(fx.B.agent1.email);
    const otherRes = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${other.accessToken}`);
    expect(otherRes.status).toBe(200);
    expect(otherRes.body.sip.username).toMatch(/^\d+:devother-1001$/);
  });

  it('same-second login after logout yields SIP expiry strictly > cutoff (D2)', async () => {
    const first = await loginAs(fx.A.agent1.email);
    await request(app.getHttpServer()).post('/auth/logout').set(CSRF).set('Cookie', first.cookies).expect(204);
    const cutoff = Number(await redis.get('revoked:devtest-1001'));
    expect(cutoff).toBeGreaterThan(0);

    const second = await loginAs(fx.A.agent1.email);
    const res = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${second.accessToken}`);
    expect(res.status).toBe(200);
    const secondBody = res.body as { sip: { username: string } };
    expect(Number(secondBody.sip.username.split(':')[0])).toBeGreaterThan(cutoff);
  });

  // CredentialIssuer: a cutoff is `revokeTime + SIP TTL` and the TTL is capped at 86400 s, so a cutoff further ahead
  // than that is corrupt. Honouring it would mint a credential living until that far-future cutoff: fail closed.
  it('implausible cutoff (more than 86400 s ahead) -> 503 unavailable, no credential; a plausible one -> 200 past it', async () => {
    const { accessToken } = await loginAs(fx.A.agent1.email);
    const get = () => request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${accessToken}`);

    // Positive control: a far but plausible cutoff (now + 86400 - 120) is honoured (expiry = cutoff + 1).
    const plausible = Math.floor(Date.now() / 1000) + 86_400 - 120;
    await redis.set('revoked:devtest-1001', String(plausible), 'EX', 120);
    const ok = await get();
    expect(ok.status, ok.text).toBe(200);
    expect(Number((ok.body as { sip: { username: string } }).sip.username.split(':')[0])).toBe(plausible + 1);

    for (const ahead of [86_400 + 120, 10 * 86_400, 4_000_000_000 - Math.floor(Date.now() / 1000)]) {
      const implausible = Math.floor(Date.now() / 1000) + ahead;
      await redis.set('revoked:devtest-1001', String(implausible), 'EX', 120);
      const res = await get();
      expect(res.status, `cutoff now+${ahead}: ${res.text}`).toBe(503);
      expect(res.body).toEqual({ error: 'unavailable' });
      expect(res.text).not.toContain('devtest-1001');
      expect(res.text).not.toContain(String(implausible));
      expect(String(res.headers['cache-control'] ?? '')).toMatch(/\bno-store\b/);
    }

    // Only devtest-1001's cutoff is corrupt: another user of the same tenant is unaffected.
    const other = await loginAs(fx.A.agent2.email);
    const otherRes = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${other.accessToken}`);
    expect(otherRes.status, otherRes.text).toBe(200);
  });

  it('returns identical 404 no_extension for no extension vs disabled extension, with Cache-Control: no-store', async () => {
    const sup = await loginAs(fx.A.supervisor.email);
    const dis = await loginAs(fx.A.disabledExtAgent.email);

    const r1 = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${sup.accessToken}`);
    const r2 = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${dis.accessToken}`);
    expect(r1.status).toBe(404);
    expect(r2.status).toBe(404);
    expect(r1.text).toBe(r2.text);
    expect(r1.body).toEqual({ error: 'no_extension' });
    expect(String(r1.headers['cache-control'] ?? '')).toMatch(/\bno-store\b/);
  });

  it('reads only through `PrismaService.forCurrentTenant` (spy)', async () => {
    const { PrismaService } = await import('../../src/database/prisma.service.js');
    const { accessToken } = await loginAs(fx.A.agent1.email);
    const spy = vi.spyOn(PrismaService.prototype, 'forCurrentTenant');
    const withTenantSpy = vi.spyOn(PrismaService.prototype, 'withTenant');
    try {
      spy.mockClear();
      withTenantSpy.mockClear();
      const res = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${accessToken}`);
      expect(res.status).toBe(200);
      // L1: once in the global AuthGuard (live session + DB role/status), once in the handler (FOR SHARE + issue).
      // Nothing on this path picks a tenant explicitly: `forCurrentTenant` delegates to `withTenant`, so the only
      // `withTenant` calls are those two, both for the token's tenant.
      expect(spy).toHaveBeenCalledTimes(2);
      expect(withTenantSpy).toHaveBeenCalledTimes(2);
      for (const call of withTenantSpy.mock.calls) expect(call[0]).toBe(fx.A.id);
    } finally {
      spy.mockRestore();
      withTenantSpy.mockRestore();
    }
  });

  it('tenant suspended after login -> 403 account_disabled', async () => {
    const { accessToken } = await loginAs(fx.B.agent1.email);
    await asOwner(owner, fx.B.id, (c) => c.query(`UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1`, [fx.B.id]));
    const res = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${accessToken}`);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'account_disabled' });
  });

  it('Redis down -> 503 unavailable', async () => {
    const { accessToken } = await loginAs(fx.A.agent1.email);
    vi.resetModules();
    applyApiTestEnv({ REDIS_URL: `redis://azid_api:${REDIS_API_PASSWORD}@127.0.0.1:1` });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');

    const downEnv = validateEnv(process.env);
    const downMod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const downApp = downMod.createNestApplication();
    configureApp(downApp, downEnv);
    await downApp.init();
    try {
      const res = await request(downApp.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${accessToken}`);
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'unavailable' });
    } finally {
      await downApp.close();
      applyApiTestEnv({ REDIS_URL });
    }
  });
});
