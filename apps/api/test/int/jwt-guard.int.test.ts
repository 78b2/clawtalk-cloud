// Spec 19 §8 1.4 + Spec 21 D8, D17, D18 jwt-guard / AuthGuard (I) — in-process Nest app (AppModule + configureApp).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Controller, Get, Req, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { insertLiveSession, seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { applyApiTestEnv, describeDb } from '../helpers/env.js';
import { baseClaims, mint, type Claims } from '../helpers/jwt.js';

describeDb('1.4 / 3 AuthGuard (D8, D17, D18)', () => {
  let app: INestApplication;
  let owner: PgPool;
  let fx: AuthFixtures;
  /**
   * Claims of a REAL live session (L1: the guard checks sid/sub against auth_sessions). Every negative below uses
   * them, so its 401 is caused by the token defect under test, not by an unknown session.
   */
  let live: Claims;

  beforeEach(async () => {
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    const sid = await insertLiveSession(owner, fx.A.id, fx.A.agent1.id);
    live = { sub: fx.A.agent1.id, tenantId: fx.A.id, role: 'AGENT', sid };
  });

  beforeAll(async () => {
    owner = ownerPool();
    applyApiTestEnv();
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { Public } = await import('../../src/modules/auth/public.decorator.js');

    @Controller('__test')
    class GuardProbeController {
      @Get('whoami')
      whoami(@Req() req: { user?: unknown }) {
        return { user: req.user ?? null };
      }

      @Public()
      @Get('open')
      open() {
        return { open: true };
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [GuardProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  const whoami = (auth?: string) => {
    const r = request(app.getHttpServer()).get('/__test/whoami');
    return auth === undefined ? r : r.set('Authorization', auth);
  };

  const now = () => Math.floor(Date.now() / 1000);

  it('no token → 401', async () => {
    expect((await whoami()).status).toBe(401);
    expect((await whoami('Bearer')).status).toBe(401);
    expect((await whoami('Bearer ')).status).toBe(401);
    expect((await whoami(`Basic ${Buffer.from('a:b').toString('base64')}`)).status).toBe(401);
    expect((await whoami(`Token ${mint.valid(baseClaims(live))}`)).status).toBe(401);
    expect((await whoami('Bearer not.a.jwt')).status).toBe(401);
  });

  it('token signed with the wrong secret → 401', async () => {
    expect((await whoami(`Bearer ${mint.wrongSecret(baseClaims(live))}`)).status).toBe(401);
  });

  it('`alg:none` token → 401', async () => {
    expect((await whoami(`Bearer ${mint.algNone(baseClaims(live))}`)).status).toBe(401);
  });

  it('HS512 token signed with the right secret → 401 (only HS256 is accepted)', async () => {
    expect((await whoami(`Bearer ${mint.hs512(baseClaims(live))}`)).status).toBe(401);
  });

  it('expired token → 401', async () => {
    expect((await whoami(`Bearer ${mint.expired(baseClaims({ ...live, iat: now() - 3600, exp: now() - 60 }))}`)).status).toBe(401);
  });

  it('wrong issuer or audience → 401', async () => {
    expect((await whoami(`Bearer ${mint.wrongIssuer(baseClaims({ ...live, iss: 'evil-issuer' }))}`)).status).toBe(401);
    expect((await whoami(`Bearer ${mint.wrongAudience(baseClaims({ ...live, aud: 'evil-audience' }))}`)).status).toBe(401);
  });

  it('3 (D8/L9): token missing `typ` or carrying `typ: "refresh"` → 401', async () => {
    expect((await whoami(`Bearer ${mint.withoutTyp(baseClaims(live))}`)).status).toBe(401);
    expect((await whoami(`Bearer ${mint.refreshTyp(baseClaims(live))}`)).status).toBe(401);
  });

  // L1: a correctly signed, unexpired access token is not enough on its own: its sid must be a live session of its sub.
  it('L1: a valid token for a random user/session, another user, a revoked or an expired session → 401', async () => {
    const random = await whoami(`Bearer ${mint.valid(baseClaims())}`);
    expect(random.status, JSON.stringify(random.body)).toBe(401);
    // Random sid for a real user, and the real sid presented as another user of the same tenant.
    expect((await whoami(`Bearer ${mint.valid(baseClaims({ ...live, sid: randomUUID() }))}`)).status).toBe(401);
    expect((await whoami(`Bearer ${mint.valid(baseClaims({ ...live, sub: fx.A.agent2.id }))}`)).status).toBe(401);
    // Right sid and sub, wrong tenant claim (RLS hides the session).
    expect((await whoami(`Bearer ${mint.valid(baseClaims({ ...live, tenantId: fx.B.id }))}`)).status).toBe(401);
    // Positive control before the session is killed.
    expect((await whoami(`Bearer ${mint.valid(baseClaims(live))}`)).status).toBe(200);
    await asOwner(owner, fx.A.id, (c) =>
      c.query(`UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'LOGOUT' WHERE id = $1`, [live.sid]),
    );
    expect((await whoami(`Bearer ${mint.valid(baseClaims(live))}`)).status, 'revoked session').toBe(401);
    const sid2 = await insertLiveSession(owner, fx.A.id, fx.A.agent1.id);
    await asOwner(owner, fx.A.id, (c) =>
      c.query(`UPDATE auth_sessions SET absolute_expires_at = now() - interval '1 second' WHERE id = $1`, [sid2]),
    );
    expect((await whoami(`Bearer ${mint.valid(baseClaims({ ...live, sid: sid2 }))}`)).status, 'expired session').toBe(401);
  });

  it('valid HS256 access token of a seeded user with a live session → 200, and `req.user` is set', async () => {
    const claims = baseClaims(live);
    const res = await whoami(`Bearer ${mint.valid(claims)}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.user).toBeTruthy();
    expect(JSON.stringify(res.body.user)).toContain(claims.sub!);
    expect(JSON.stringify(res.body.user)).toContain(claims.tenantId!);
  });

  it('`@Public()` routes skip the guard', async () => {
    const open = await request(app.getHttpServer()).get('/__test/open');
    expect(open.status).toBe(200);
    expect(open.body).toEqual({ open: true });
    const withJunk = await request(app.getHttpServer()).get('/__test/open').set('Authorization', 'Bearer junk');
    expect(withJunk.status).toBe(200);
    expect((await request(app.getHttpServer()).get('/health')).status).toBe(200);
  });
});
