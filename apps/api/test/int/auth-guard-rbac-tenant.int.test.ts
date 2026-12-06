// Spec 21 D8, D16–D18, D23, D29 & §11.2 — AuthGuard token replay, RBAC 4x4 matrix, SUPER_ADMIN scope,
// TenantContext concurrency (100 interleaved flows), missing context -> generic 500, and configureApp (CORS/headers/WS Origin) (I).
import 'reflect-metadata';
import type { Server } from 'node:http';
import { Controller, Get, Inject, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { UserRole } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import { io } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis, REDIS_URL } from '../helpers/env.js';
import { baseClaims, mint } from '../helpers/jwt.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

describeRedis('3 AuthGuard, RBAC, TenantContext & configureApp', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let baseUrl: string;
  let fx: AuthFixtures;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    applyApiTestEnv({ REDIS_URL });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { PrismaService } = await import('../../src/database/prisma.service.js');
    const { Public } = await import('../../src/modules/auth/public.decorator.js');
    const { Roles } = await import('../../src/modules/auth/roles.decorator.js');

    @Controller('__rbac-probe')
    class RbacProbeController {
      constructor(@Inject(PrismaService) private readonly prisma: InstanceType<typeof PrismaService>) {}

      @Get('any')
      anyRole() {
        return { ok: true };
      }

      @Roles(UserRole.AGENT)
      @Get('agent')
      agent() {
        return { min: 'AGENT' };
      }

      @Roles(UserRole.SUPERVISOR)
      @Get('supervisor')
      supervisor() {
        return { min: 'SUPERVISOR' };
      }

      @Roles(UserRole.ADMIN)
      @Get('admin')
      admin() {
        return { min: 'ADMIN' };
      }

      @Roles(UserRole.SUPER_ADMIN)
      @Get('super-admin')
      superAdmin() {
        return this.prisma.forCurrentTenant(async (tx) => {
          const users = await tx.user.findMany({ select: { id: true, tenantId: true } });
          return { users };
        });
      }

      @Get('tenant-users-slow')
      tenantUsersSlow() {
        return this.prisma.forCurrentTenant(async (tx) => {
          await tx.$executeRaw`SELECT pg_sleep(0.02)`;
          const rows = await tx.user.findMany({ select: { id: true, tenantId: true } });
          return { tenantIds: [...new Set(rows.map((r) => r.tenantId))] };
        });
      }

      @Public()
      @Get('missing-context')
      missingContext() {
        return this.prisma.forCurrentTenant(async (tx) => tx.user.findMany());
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [RbacProbeController],
    }).compile();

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

  /** L1: tokens for positive controls come from a REAL login, so their sid is a live session of their sub. */
  async function loginAs(email: string): Promise<{ accessToken: string; sid: string; sub: string; tenantId: string }> {
    const r = await request(app.getHttpServer())
      .post('/auth/login')
      .set({ Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' })
      .send({ email, password: fx.password });
    expect(r.status, `login ${email}: ${r.text}`).toBe(200);
    const accessToken = r.body.accessToken as string;
    const claims = JSON.parse(Buffer.from(accessToken.split('.')[1]!, 'base64url').toString('utf8')) as {
      sid: string;
      sub: string;
      tenantId: string;
    };
    return { accessToken, ...claims };
  }

  it('rejects `typ: "refresh"` and Sprint 1 tokens without `typ` on every authenticated route (L9)', async () => {
    const session = await loginAs(fx.A.agent1.email);
    // Same claims as a real live session, so the 401s can only come from `typ`.
    const claims = baseClaims({ sub: session.sub, tenantId: session.tenantId, sid: session.sid });
    const badTokens = [mint.refreshTyp(claims), mint.withoutTyp(claims)];
    for (const tok of badTokens) {
      for (const path of ['/auth/me', '/telephony/credentials', '/__rbac-probe/any']) {
        const res = await request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${tok}`);
        expect(res.status, `${path}`).toBe(401);
      }
    }
    // Positive controls: the same claims with `typ: 'access'`, and the login's own token, pass the guard.
    const good = mint.valid(claims);
    expect((await request(app.getHttpServer()).get('/__rbac-probe/any').set('Authorization', `Bearer ${good}`)).status).toBe(200);
    expect((await request(app.getHttpServer()).get('/__rbac-probe/any').set('Authorization', `Bearer ${session.accessToken}`)).status).toBe(
      200,
    );
  });

  it('enforces the full 4x4 RBAC matrix (one logged-in user per role) and scopes SUPER_ADMIN to its own tenant only (D16, D17)', async () => {
    const users: Array<[UserRole, string]> = [
      ['AGENT', fx.A.agent1.email],
      ['SUPERVISOR', fx.A.supervisor.email],
      ['ADMIN', fx.A.admin.email],
      ['SUPER_ADMIN', fx.A.superAdmin.email],
    ];
    const endpoints: Array<[string, number]> = [
      ['agent', 0],
      ['supervisor', 1],
      ['admin', 2],
      ['super-admin', 3],
    ];
    for (let rIdx = 0; rIdx < users.length; rIdx++) {
      const [role, email] = users[rIdx]!;
      const { accessToken: tok } = await loginAs(email);
      const anyRes = await request(app.getHttpServer()).get('/__rbac-probe/any').set('Authorization', `Bearer ${tok}`);
      expect(anyRes.status, `${role} -> any`).toBe(200);

      for (const [ep, minIdx] of endpoints) {
        const res = await request(app.getHttpServer()).get(`/__rbac-probe/${ep}`).set('Authorization', `Bearer ${tok}`);
        expect(res.status, `${role} -> ${ep}`).toBe(rIdx >= minIdx ? 200 : 403);
        if (ep === 'super-admin' && res.status === 200) {
          const tenantIds = new Set((res.body.users as Array<{ tenantId: string }>).map((u) => u.tenantId));
          expect(tenantIds).toEqual(new Set([fx.A.id]));
        }
      }
    }
  });

  // L1: the role claim alone no longer counts; the guard uses the role stored in the database.
  it('L1: a role claim on its own grants nothing: an AGENT session with a SUPER_ADMIN claim -> 403; a demotion applies at once', async () => {
    const agent = await loginAs(fx.A.agent1.email);
    const forged = mint.valid(baseClaims({ sub: agent.sub, tenantId: agent.tenantId, sid: agent.sid, role: 'SUPER_ADMIN' }));
    for (const ep of ['supervisor', 'admin', 'super-admin']) {
      const res = await request(app.getHttpServer()).get(`/__rbac-probe/${ep}`).set('Authorization', `Bearer ${forged}`);
      expect(res.status, `forged SUPER_ADMIN claim -> ${ep}`).toBe(403);
    }
    // Positive control: the same forged token passes where an AGENT may go (so the 403s are the role check).
    expect((await request(app.getHttpServer()).get('/__rbac-probe/agent').set('Authorization', `Bearer ${forged}`)).status).toBe(200);
    // A SUPER_ADMIN claim on a token without a live session is not even authenticated.
    const noSession = mint.valid(baseClaims({ sub: fx.A.superAdmin.id, tenantId: fx.A.id, role: 'SUPER_ADMIN' }));
    expect((await request(app.getHttpServer()).get('/__rbac-probe/any').set('Authorization', `Bearer ${noSession}`)).status).toBe(401);

    // Demotion: the admin's still-valid token loses ADMIN as soon as the database says AGENT.
    const admin = await loginAs(fx.A.admin.email);
    expect((await request(app.getHttpServer()).get('/__rbac-probe/admin').set('Authorization', `Bearer ${admin.accessToken}`)).status).toBe(
      200,
    );
    await asOwner(owner, fx.A.id, (c) => c.query(`UPDATE users SET role = 'AGENT' WHERE id = $1`, [fx.A.admin.id]));
    expect((await request(app.getHttpServer()).get('/__rbac-probe/admin').set('Authorization', `Bearer ${admin.accessToken}`)).status).toBe(
      403,
    );
    // Suspension: the same token is now 403 account_disabled everywhere.
    await asOwner(owner, fx.A.id, (c) => c.query(`UPDATE users SET status = 'SUSPENDED' WHERE id = $1`, [fx.A.admin.id]));
    const susp = await request(app.getHttpServer()).get('/__rbac-probe/any').set('Authorization', `Bearer ${admin.accessToken}`);
    expect(susp.status).toBe(403);
    expect(susp.body).toEqual({ error: 'account_disabled' });
  });

  it('100 interleaved requests from tenant A and B each see only their own rows (D18)', async () => {
    const tokA = (await loginAs(fx.A.agent1.email)).accessToken;
    const tokB = (await loginAs(fx.B.agent1.email)).accessToken;

    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => {
        const expected = i % 2 === 0 ? fx.A.id : fx.B.id;
        const tok = i % 2 === 0 ? tokA : tokB;
        return request(baseUrl)
          .get('/__rbac-probe/tenant-users-slow')
          .set('Authorization', `Bearer ${tok}`)
          .then((r) => ({ status: r.status, expected, tenantIds: r.body.tenantIds as string[] }));
      }),
    );

    for (const r of results) {
      expect(r.status).toBe(200);
      expect(r.tenantIds).toEqual([r.expected]);
    }
  });

  it('missing TenantContext returns generic 500 with no internal detail', async () => {
    const res = await request(app.getHttpServer()).get('/__rbac-probe/missing-context');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'internal_error' });
    expect(res.text).not.toMatch(/MissingTenantContextError|AsyncLocalStorage|prisma|stack/i);
  });

  it('configureApp enforces CORS headers, helmet headers, and rejects bad socket.io Origin', async () => {
    const preflight = await request(app.getHttpServer())
      .options('/auth/login')
      .set('Origin', TEST_WEB_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-azid-csrf');
    expect(preflight.headers['access-control-allow-origin']).toBe(TEST_WEB_ORIGIN);
    expect(preflight.headers['access-control-allow-credentials']).toBe('true');
    expect(String(preflight.headers['access-control-allow-headers'] ?? '').toLowerCase()).toContain('x-azid-csrf');

    const health = await request(app.getHttpServer()).get('/health');
    expect(health.headers['x-content-type-options']).toBe('nosniff');
    expect(health.headers['x-powered-by']).toBeUndefined();

    const handshake = (origin: string) => {
      const sock = io(`${baseUrl}/realtime`, {
        transports: ['websocket'],
        reconnection: false,
        extraHeaders: { origin },
        auth: { token: 'anything' },
      });
      return new Promise<Error>((resolve) => {
        sock.once('connect_error', resolve);
        sock.once('connect', () => resolve(new Error('unexpectedly connected')));
      }).finally(() => sock.close());
    };
    // Positive control: with the allowed Origin the upgrade succeeds and the gateway itself rejects the bad token.
    expect((await handshake(TEST_WEB_ORIGIN)).message).toBe('unauthorized');
    // §6: a bad Origin fails the HTTP upgrade, before the gateway ever sees the token (so no `unauthorized` message).
    for (const origin of ['https://evil.example', `${TEST_WEB_ORIGIN}/`, 'null']) {
      const err = await handshake(origin);
      expect(err.message, origin).not.toBe('unexpectedly connected');
      expect(err.message, origin).not.toBe('unauthorized');
    }
  });
});
