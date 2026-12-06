// Sprint 4 task 4.10 — User & extension admin CRUD + closing the L9 users.email creation oracle (I).
import 'reflect-metadata';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };

async function loginBearer(app: INestApplication, email: string, password: string, ip = '198.51.100.10') {
  const res = await request(app.getHttpServer()).post('/auth/login').set({ ...CSRF, 'x-forwarded-for': ip }).send({ email, password });
  expect(res.status, `login ${email}: ${res.text}`).toBe(200);
  return res.body as { accessToken: string; user: { id: string; tenantId: string; role: string } };
}

function connectRealtime(baseUrl: string, token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(`${baseUrl}/realtime`, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { origin: TEST_WEB_ORIGIN, 'x-forwarded-for': '198.51.100.50' },
      auth: { token },
    });
    const t = setTimeout(() => {
      socket.close();
      reject(new Error('realtime timeout'));
    }, 5_000);
    socket.once('connect', () => {
      clearTimeout(t);
      resolve(socket);
    });
    socket.once('connect_error', (err) => {
      clearTimeout(t);
      socket.close();
      reject(err);
    });
  });
}

describeRedis('4.10 Users & extension admin CRUD (L9 anti-oracle, RBAC, live revocation)', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let baseUrl: string;
  let fx: AuthFixtures;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);

    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
    const addr = (app.getHttpServer() as Server).address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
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

  it('enforces RBAC (AGENT and SUPERVISOR get 403) and rank limits (ADMIN cannot invite/modify SUPER_ADMIN)', async () => {
    const agent = await loginBearer(app, fx.A.agent1.email, fx.password);
    const sup = await loginBearer(app, fx.A.supervisor.email, fx.password);
    const admin = await loginBearer(app, fx.A.admin.email, fx.password);

    for (const caller of [agent, sup]) {
      expect((await request(app.getHttpServer()).get('/users').set('Authorization', `Bearer ${caller.accessToken}`)).status).toBe(403);
      expect(
        (
          await request(app.getHttpServer())
            .post('/users/invite')
            .set('Authorization', `Bearer ${caller.accessToken}`)
            .send({ email: 'new@example.invalid', firstName: 'A', lastName: 'B', role: 'AGENT' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app.getHttpServer())
            .patch(`/users/${fx.A.agent2.id}`)
            .set('Authorization', `Bearer ${caller.accessToken}`)
            .send({ firstName: 'Blocked' })
        ).status,
      ).toBe(403);
    }

    // ADMIN cannot create a SUPER_ADMIN or edit an existing SUPER_ADMIN
    const escInvite = await request(app.getHttpServer())
      .post('/users/invite')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ email: 'super2@example.invalid', firstName: 'Root', lastName: 'Two', role: 'SUPER_ADMIN' });
    expect(escInvite.status).toBe(403);

    const editSuper = await request(app.getHttpServer())
      .patch(`/users/${fx.A.superAdmin.id}`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ firstName: 'Hack' });
    expect(editSuper.status).toBe(403);

    const promote = await request(app.getHttpServer())
      .patch(`/users/${fx.A.agent1.id}`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ role: 'SUPER_ADMIN' });
    expect(promote.status).toBe(403);

    // Cross-tenant PATCH returns 404 (RLS hides Tenant B users)
    const crossTenant = await request(app.getHttpServer())
      .patch(`/users/${fx.B.agent1.id}`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ firstName: 'Cross' });
    expect(crossTenant.status).toBe(404);
  });

  it('L9 creation oracle: inviting an existing email in Tenant B returns the exact same 202 as a brand-new email (even with colliding ext)', async () => {
    const adminA = await loginBearer(app, fx.A.admin.email, fx.password);

    const brandNew = await request(app.getHttpServer())
      .post('/users/invite')
      .set('Authorization', `Bearer ${adminA.accessToken}`)
      .send({
        email: 'brand-new-agent@example.invalid',
        firstName: 'Brand',
        lastName: 'New',
        role: 'AGENT',
        extensionNumber: '1099',
        password: 'ValidPassword123!',
      });

    // Tenant B's existing email, ALSO tested with an extension already used inside Tenant A ('1001')
    const crossTenantExisting = await request(app.getHttpServer())
      .post('/users/invite')
      .set('Authorization', `Bearer ${adminA.accessToken}`)
      .send({
        email: fx.B.agent1.email,
        firstName: 'Probe',
        lastName: 'Oracle',
        role: 'AGENT',
        extensionNumber: '1001',
        password: 'ValidPassword123!',
      });

    // Brand-new email WITH an extension already taken in Tenant A ('1001') also returns 202 so extension collisions don't leak email state
    const brandNewExtCollision = await request(app.getHttpServer())
      .post('/users/invite')
      .set('Authorization', `Bearer ${adminA.accessToken}`)
      .send({
        email: 'brand-new-no-ext@example.invalid',
        firstName: 'Brand2',
        lastName: 'Two',
        role: 'AGENT',
        extensionNumber: '1001',
      });

    expect(brandNew.status).toBe(202);
    expect(crossTenantExisting.status).toBe(202);
    expect(brandNewExtCollision.status).toBe(202);
    expect(brandNew.body).toEqual({ accepted: true });
    expect(crossTenantExisting.body).toEqual(brandNew.body);
    expect(brandNewExtCollision.body).toEqual(brandNew.body);

    // Tenant A's newly created user can log in and has L-a sip_user=<slug>-1099
    const listRes = await request(app.getHttpServer()).get('/users').set('Authorization', `Bearer ${adminA.accessToken}`);
    expect(listRes.status).toBe(200);
    const created = (listRes.body as Array<{ email: string; extension: { sipUser: string } | null }>).find(
      (u) => u.email === 'brand-new-agent@example.invalid',
    );
    expect(created?.extension?.sipUser).toBe(`${fx.A.slug}-1099`);

    const logged = await loginBearer(app, 'brand-new-agent@example.invalid', 'ValidPassword123!', '198.51.100.11');
    expect(logged.user.tenantId).toBe(fx.A.id);
  });

  it('suspending a user or disabling their extension revokes active sessions, disconnects /realtime, and writes SIP cutoff', async () => {
    const adminA = await loginBearer(app, fx.A.admin.email, fx.password);
    const victim = await loginBearer(app, fx.A.agent1.email, fx.password, '198.51.100.12');
    const socket = await connectRealtime(baseUrl, victim.accessToken);
    const events: string[] = [];
    socket.on('session.revoked', (p: { reason: string }) => events.push(`revoked:${p.reason}`));
    const disconnected = new Promise<void>((res) => socket.once('disconnect', () => res()));

    try {
      // Disabling extension first sets SIP cutoff and denies /telephony/credentials
      const extOff = await request(app.getHttpServer())
        .patch(`/users/${fx.A.agent1.id}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ extensionEnabled: false });
      expect(extOff.status).toBe(200);
      expect(extOff.body.extension.enabled).toBe(false);
      expect(await redis.get(`revoked:${fx.A.agent1.sipUser!}`)).toMatch(/^[0-9]+$/);
      expect(
        (await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${victim.accessToken}`)).status,
      ).toBe(404);

      // Reassigning colliding extension in same tenant -> 409
      const dupExt = await request(app.getHttpServer())
        .patch(`/users/${fx.A.agent1.id}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ extensionNumber: '1002' });
      expect(dupExt.status).toBe(409);

      // Suspending victim revokes sessions + disconnects socket immediately
      const susp = await request(app.getHttpServer())
        .patch(`/users/${fx.A.agent1.id}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ status: 'SUSPENDED' });
      expect(susp.status).toBe(200);
      expect(susp.body.status).toBe('SUSPENDED');

      await disconnected;
      expect(events).toContain('revoked:USER_DISABLED');
      expect((await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${victim.accessToken}`)).status).toBe(401);
    } finally {
      socket.close();
      await redis.del(`revoked:${fx.A.agent1.sipUser!}`);
    }
  });
});
