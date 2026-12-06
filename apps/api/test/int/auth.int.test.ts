// Spec 21 §6, D8–D15 & §11.2 — Auth endpoints (login, refresh, logout, /auth/me) + Redis rate limits (I).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_API_PASSWORD, REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };

function extractCookie(setCookie: string[] | string | undefined, name = 'azid_rt'): { raw: string; value: string } | null {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const line = list.find((s) => s.startsWith(`${name}=`));
  if (!line) return null;
  const semi = line.indexOf(';');
  const pair = semi === -1 ? line : line.slice(0, semi);
  return { raw: line, value: pair.slice(name.length + 1) };
}

// `rl:*` and the fixtures' EXACT revocation keys only (never a `revoked:` pattern: see helpers/redis-keys.ts).
const clearRedisTestKeys = clearFixtureRedisKeys;

describeRedis('3 Auth module (login, refresh, logout, rate limits)', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  /** The app's own REDIS_CLIENT token (same module graph as `app`; later tests call vi.resetModules()). */
  let redisClientToken: unknown;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearRedisTestKeys(redis);

    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    redisClientToken = (await import('../../src/redis/redis.constants.js')).REDIS_CLIENT;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (redis) {
      await clearRedisTestKeys(redis).catch(() => undefined);
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await clearRedisTestKeys(redis);
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
  });

  const login = (email: string, password: string, headers: Record<string, string> = CSRF, ip = '10.99.0.1') =>
    request(app.getHttpServer())
      .post('/auth/login')
      .set({ 'x-forwarded-for': ip, ...headers })
      .send({ email, password });

  describe('login', () => {
    it('200 shape, cookie attributes, case-insensitive/trimmed email, no-store, and GET /auth/me', async () => {
      const res = await login(`  ${fx.A.agent1.email.toUpperCase()}  `, fx.password);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(String(res.headers['cache-control'] ?? '')).toMatch(/\bno-store\b/);
      expect(Object.keys(res.body).sort()).toEqual(['accessToken', 'accessTokenExpiresAt', 'user']);
      expect(res.body.user).toEqual({
        id: fx.A.agent1.id,
        tenantId: fx.A.id,
        tenantSlug: fx.A.slug,
        role: 'AGENT',
        firstName: fx.A.slug,
        lastName: 'AGENT',
        extension: '1001',
      });

      const cookie = extractCookie(res.headers['set-cookie']);
      expect(cookie).not.toBeNull();
      expect(cookie!.value).toMatch(new RegExp(`^v1\\.${fx.A.id}\\.[A-Za-z0-9_-]{43}$`));
      expect(cookie!.raw).toMatch(/\bHttpOnly\b/i);
      expect(cookie!.raw).toMatch(/\bSecure\b/i);
      expect(cookie!.raw).toMatch(/\bSameSite=Strict\b/i);
      expect(cookie!.raw).toMatch(/\bPath=\/auth\b/i);

      const me = await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${res.body.accessToken}`);
      expect(me.status).toBe(200);
      expect(me.body).toEqual({ user: res.body.user });
      expect(String(me.headers['cache-control'] ?? '')).toMatch(/\bno-store\b/);
    });

    it('D13: unknown-email and wrong-password 401s are byte-identical, and dummy argon2 verify runs on unknown emails', async () => {
      const { PasswordHasher } = await import('../../src/modules/auth/password-hasher.js');
      const spy = vi.spyOn(PasswordHasher.prototype, 'verify');
      try {
        spy.mockClear();
        const unknown = await login('nobody-here@example.invalid', fx.password);
        expect(spy).toHaveBeenCalledTimes(1);

        spy.mockClear();
        const wrong = await login(fx.A.agent1.email, `${fx.password}-wrong`);
        expect(spy).toHaveBeenCalledTimes(1);

        expect(unknown.status).toBe(401);
        expect(wrong.status).toBe(401);
        expect(unknown.text).toBe(wrong.text);
        expect(unknown.body).toEqual({ error: 'invalid_credentials' });
        expect(extractCookie(unknown.headers['set-cookie'])).toBeNull();
        expect(extractCookie(wrong.headers['set-cookie'])).toBeNull();
      } finally {
        spy.mockRestore();
      }
    });

    // D13 timing half: an unknown email must cost about one argon2 verify, like a wrong password. Each attempt uses its
    // own forwarded IP (TRUST_PROXY_HOPS=1) so the D12 per-IP and per-(email, IP) limits never short-circuit a request.
    it('D13: unknown-email and wrong-password 401s take the same time within tolerance (one argon2 verify each)', async () => {
      const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
      const timed = async (email: string, password: string, ip: string) => {
        const t0 = performance.now();
        const res = await login(email, password, CSRF, ip);
        const ms = performance.now() - t0;
        expect(res.status, `${email}: ${res.text}`).toBe(401);
        return ms;
      };
      // Warm-up (JIT, pool connections, dummy hash) so the first samples are not outliers.
      await timed('warmup-unknown@example.invalid', 'x', '10.98.1.1');
      await timed(fx.A.agent1.email, 'warmup-wrong', '10.98.1.2');
      const unknown: number[] = [];
      const wrong: number[] = [];
      for (let i = 0; i < 8; i++) {
        unknown.push(await timed(`nobody-${i}-${randomUUID().slice(0, 8)}@example.invalid`, 'whatever-pw', `10.98.2.${i + 1}`));
        wrong.push(await timed(fx.A.agent1.email, `wrong-pw-${i}`, `10.98.3.${i + 1}`));
      }
      const mu = median(unknown);
      const mw = median(wrong);
      // Positive control: a wrong password really pays for argon2id (D7 ~33 ms), so equal timing is meaningful.
      expect(mw, `wrong-password median ${mw.toFixed(1)} ms is too fast to contain an argon2id verify`).toBeGreaterThan(10);
      // Negative: skipping the dummy verify makes unknown emails ~1-3 ms, far below half of a wrong password.
      expect(mu, `unknown ${mu.toFixed(1)} ms vs wrong ${mw.toFixed(1)} ms`).toBeGreaterThan(mw * 0.5);
      expect(Math.abs(mu - mw), `unknown ${mu.toFixed(1)} ms vs wrong ${mw.toFixed(1)} ms`).toBeLessThan(Math.max(30, mw * 0.5));
    });

    it('D14: suspended tenant and INVITED user return 403 account_disabled ONLY after correct password; wrong password -> 401', async () => {
      await asOwner(owner, fx.B.id, (c) => c.query(`UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1`, [fx.B.id]));

      const badPwSusp = await login(fx.B.agent1.email, 'wrong-pw');
      expect(badPwSusp.status).toBe(401);
      expect(badPwSusp.body).toEqual({ error: 'invalid_credentials' });

      const goodPwSusp = await login(fx.B.agent1.email, fx.password);
      expect(goodPwSusp.status).toBe(403);
      expect(goodPwSusp.body).toEqual({ error: 'account_disabled' });

      const badPwInv = await login(fx.A.invited.email, 'wrong-pw');
      expect(badPwInv.status).toBe(401);

      const goodPwInv = await login(fx.A.invited.email, fx.password);
      expect(goodPwInv.status).toBe(403);
      expect(goodPwInv.body).toEqual({ error: 'account_disabled' });
    });

    it('D11 & validation: missing/bad Origin -> 403, missing CSRF -> 403, >16KB -> 413, bad body -> 400', async () => {
      for (const hdrs of [
        { 'X-AZID-CSRF': '1' }, // missing Origin
        { Origin: 'https://evil.example', 'X-AZID-CSRF': '1' },
        { Origin: 'null', 'X-AZID-CSRF': '1' },
        { Origin: TEST_WEB_ORIGIN }, // missing CSRF
        { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '0' },
      ] as Record<string, string>[]) {
        const r = await request(app.getHttpServer())
          .post('/auth/login')
          .set(hdrs)
          .send({ email: fx.A.agent1.email, password: fx.password });
        expect(r.status, JSON.stringify(hdrs)).toBe(403);
        expect(r.body).toEqual({ error: 'forbidden_origin' });
      }

      const tooBig = await login(fx.A.agent1.email, 'x'.repeat(20_000));
      expect(tooBig.status).toBe(413);

      for (const badBody of [
        {},
        { email: 'a', password: 'x' },
        { email: fx.A.agent1.email, password: '' },
        { email: 123, password: 'x' },
      ]) {
        const r = await request(app.getHttpServer()).post('/auth/login').set(CSRF).send(badBody);
        expect(r.status, JSON.stringify(badBody)).toBe(400);
        expect(r.body).toEqual({ error: 'bad_request' });
      }
    });
  });

  describe('rate limits', () => {
    it('21st request from one IP -> 429 with Retry-After; 6th failure per email+IP -> 429 for both existing and unknown email', async () => {
      // 1..5 failures for existing email, 6th -> 429
      for (let i = 0; i < 5; i++) {
        const r = await login(fx.A.agent1.email, 'wrong-pw', CSRF, '198.51.100.10');
        expect(r.status, `existing attempt ${i + 1}`).toBe(401);
      }
      const blockedExisting = await login(fx.A.agent1.email, fx.password, CSRF, '198.51.100.10');
      expect(blockedExisting.status).toBe(429);
      expect(blockedExisting.body).toEqual({ error: 'rate_limited' });
      expect(Number(blockedExisting.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // Same for non-existing email (no enumeration via rate-limit difference).
      for (let i = 0; i < 5; i++) {
        const r = await login('missing-rl@example.invalid', 'wrong-pw', CSRF, '198.51.100.11');
        expect(r.status, `unknown attempt ${i + 1}`).toBe(401);
      }
      const blockedUnknown = await login('missing-rl@example.invalid', 'wrong-pw', CSRF, '198.51.100.11');
      expect(blockedUnknown.status).toBe(429);
      expect(Number(blockedUnknown.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // 20 requests across different emails from one IP -> 21st -> 429
      for (let i = 0; i < 20; i++) {
        const r = await login(`u${i}@example.invalid`, 'pw', CSRF, '198.51.100.12');
        expect(r.status, `ip attempt ${i + 1}`).toBe(401);
      }
      const blockedIp = await login('u99@example.invalid', 'pw', CSRF, '198.51.100.12');
      expect(blockedIp.status).toBe(429);
      expect(Number(blockedIp.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    });

    // M4: the per-email rule (30/h) counts FAILED logins only. Before the fix every attempt counted, so a user who
    // logged in 30 times in an hour (tabs, re-logins) locked themselves out. Distinct IPs keep the per-IP (20/10 min)
    // and per-(email, IP) (5 failures/15 min) limits out of the way, so only the per-email counter is under test.
    it('M4: 31 successful logins for one email within the hour are all allowed (successes do not use the per-email budget)', async () => {
      for (let i = 0; i < 31; i++) {
        const r = await login(fx.A.agent1.email, fx.password, CSRF, `198.51.100.${100 + i}`);
        expect(r.status, `successful login ${i + 1}: ${r.text}`).toBe(200);
      }
    });

    // Documented residual (spec 21 §12, M4): an attacker with 6+ IPs can lock a victim's email out for up to 1 h by
    // spending its 30-failure budget. Accepted trade-off against unlimited distributed guessing; pinned here.
    it('M4 residual: 30 wrong passwords from 6 IPs, then the correct one from a 7th IP -> 429', async () => {
      // 30 failures: 6 IPs x 5 failures (each stays at the per-(email, IP) limit, never above it).
      for (let ip = 0; ip < 6; ip++) {
        for (let n = 0; n < 5; n++) {
          const r = await login(fx.A.agent2.email, `wrong-${ip}-${n}`, CSRF, `203.0.113.${10 + ip}`);
          expect(r.status, `failure ip ${ip} #${n + 1}`).toBe(401);
        }
      }
      const blocked = await login(fx.A.agent2.email, fx.password, CSRF, '203.0.113.99');
      expect(blocked.status, blocked.text).toBe(429);
      expect(blocked.body).toEqual({ error: 'rate_limited' });
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      // Per email: another user from the same fresh IP is unaffected.
      expect((await login(fx.A.agent1.email, fx.password, CSRF, '203.0.113.99')).status).toBe(200);
    });

    // M4/L2 at the counter level: the reservation a correct password made is released, so both email counters read
    // exactly what they read before the success. Keys are `rl:<rule>:<emailHash>[:<ip>]` (HMAC: found by SCAN; the
    // rl:* space is empty at test start, beforeEach).
    it('M4: a correct password leaves the per-email and per-(email, IP) failure counters unchanged', async () => {
      const ip = '203.0.113.60';
      const counters = async () => {
        const read = async (pattern: string) => {
          const keys: string[] = [];
          let cursor = '0';
          do {
            const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
            cursor = next;
            keys.push(...batch);
          } while (cursor !== '0');
          return Promise.all(keys.sort().map(async (k) => [k, await redis.get(k)] as const));
        };
        return { email: await read('rl:login:email:*'), fail: await read('rl:login:fail:*') };
      };
      expect((await login(fx.B.agent1.email, 'wrong-once', CSRF, ip)).status).toBe(401);
      const afterFailure = await counters();
      // Positive control: one failure is visible on both counters.
      expect(afterFailure.email.map(([, v]) => v)).toEqual(['1']);
      expect(afterFailure.fail.map(([, v]) => v)).toEqual(['1']);

      for (let i = 0; i < 3; i++) expect((await login(fx.B.agent1.email, fx.password, CSRF, ip)).status).toBe(200);
      expect(await counters(), 'three successful logins changed a failure counter').toEqual(afterFailure);
    });

    it('M4: a success in between does not reset or consume the failure budget (4 failures + success + 1 failure -> 6th attempt 429)', async () => {
      const ip = '203.0.113.50';
      for (let n = 0; n < 4; n++) expect((await login(fx.B.agent1.email, `wrong-${n}`, CSRF, ip)).status).toBe(401);
      expect((await login(fx.B.agent1.email, fx.password, CSRF, ip)).status).toBe(200);
      expect((await login(fx.B.agent1.email, 'wrong-4', CSRF, ip)).status, '5th failure is still allowed').toBe(401);
      expect((await login(fx.B.agent1.email, fx.password, CSRF, ip)).status, 'after 5 failures').toBe(429);
    });

    // L2: the failure check and the increment are one atomic reservation, so parallel wrong guesses cannot all slip
    // past a "4 so far" check. At most 5 of 12 concurrent wrong attempts reach a verify (401); the rest are 429.
    it('L2: 12 concurrent wrong-password attempts from one IP -> at most 5 x 401, the rest 429', async () => {
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) => login(fx.B.agent2.email, `parallel-wrong-${i}`, CSRF, '203.0.113.77')),
      );
      const statuses = results.map((r) => r.status);
      expect(
        statuses.every((s) => s === 401 || s === 429),
        statuses.join(','),
      ).toBe(true);
      expect(statuses.filter((s) => s === 401).length, statuses.join(',')).toBeLessThanOrEqual(5);
      expect(statuses.filter((s) => s === 401).length, 'positive control: some attempts were verified').toBeGreaterThan(0);
      expect((await login(fx.B.agent2.email, fx.password, CSRF, '203.0.113.77')).status).toBe(429);
    });

    it('Redis down on login -> 503 unavailable', async () => {
      vi.resetModules();
      applyApiTestEnv({ REDIS_URL: `redis://azid_api:${REDIS_API_PASSWORD}@127.0.0.1:1`, TRUST_PROXY_HOPS: '1' });
      const { validateEnv } = await import('../../src/config/env.schema.js');
      const { AppModule } = await import('../../src/app.module.js');
      const { configureApp } = await import('../../src/common/http/configure-app.js');

      const downEnv = validateEnv(process.env);
      const downMod = await Test.createTestingModule({ imports: [AppModule] }).compile();
      const downApp = downMod.createNestApplication();
      configureApp(downApp, downEnv);
      await downApp.init();
      try {
        const res = await request(downApp.getHttpServer())
          .post('/auth/login')
          .set(CSRF)
          .send({ email: fx.A.agent1.email, password: fx.password });
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ error: 'unavailable' });
      } finally {
        await downApp.close();
        applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
      }
    });
  });

  describe('refresh & logout', () => {
    it('refresh rotates cookie; reuse after 11 s -> 401, revokes session (REFRESH_REUSE), sets SIP cutoff, and newest token -> 401', async () => {
      const l = await login(fx.A.agent1.email, fx.password);
      expect(l.status).toBe(200);
      const c1 = extractCookie(l.headers['set-cookie'])!.value;

      const r1 = await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c1}`);
      expect(r1.status).toBe(200);
      const c2 = extractCookie(r1.headers['set-cookie'])!.value;
      expect(c2).not.toBe(c1);

      // Push c1's used_at 11 s into the past to simulate >10 s replay without sleeping 11 s.
      await asOwner(owner, fx.A.id, (c) =>
        c.query(`UPDATE refresh_tokens SET used_at = now() - interval '11 seconds' WHERE used_at IS NOT NULL`),
      );

      const reuse = await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c1}`);
      expect(reuse.status).toBe(401);
      expect(reuse.body).toEqual({ error: 'invalid_session' });
      expect(extractCookie(reuse.headers['set-cookie'])?.value).toBe('');

      // Newest cookie c2 is dead too, session has REFRESH_REUSE, and Redis cutoff is set.
      const afterReuse = await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c2}`);
      expect(afterReuse.status).toBe(401);

      const sess = await asOwner(owner, fx.A.id, (c) =>
        c.query<{ revoke_reason: string | null }>(`SELECT revoke_reason::text FROM auth_sessions`),
      );
      expect(sess.rows[0]?.revoke_reason).toBe('REFRESH_REUSE');
      expect(Number(await redis.get('revoked:devtest-1001'))).toBeGreaterThan(Math.floor(Date.now() / 1000));
    });

    // Spec 21 §6 refresh reuse + D6: the session is revoked in Postgres either way; if the SIP revoke then fails
    // (Redis down), fail loud with 503 unavailable, like logout, and STILL clear the cookie. Redis is "down" for the
    // revocation write only: the app's own ioredis client rejects the `revoked:` EVAL the way ioredis does on a
    // refused connection, while the refresh rate limiter (also EVAL) keeps working, so the request reaches reuse.
    it('refresh reuse with the SIP revoke failing (Redis down) -> 503 unavailable, cookie cleared, session still revoked', async () => {
      const l = await login(fx.A.agent1.email, fx.password);
      expect(l.status).toBe(200);
      const c1 = extractCookie(l.headers['set-cookie'])!.value;
      const r1 = await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c1}`);
      expect(r1.status).toBe(200);
      const c2 = extractCookie(r1.headers['set-cookie'])!.value;
      await asOwner(owner, fx.A.id, (c) =>
        c.query(`UPDATE refresh_tokens SET used_at = now() - interval '11 seconds' WHERE used_at IS NOT NULL`),
      );

      const client = app.get<Redis>(redisClientToken as symbol);
      const realEval = client.eval.bind(client) as (...a: unknown[]) => Promise<unknown>;
      const revokeAttempts: string[] = [];
      // eval(script, numKeys, KEYS[1], ...): the revocation script's key is `revoked:<sipUser>`.
      const failRevokes = (...args: unknown[]): Promise<unknown> => {
        const key = typeof args[2] === 'string' ? args[2] : '';
        if (key.startsWith('revoked:')) {
          revokeAttempts.push(key);
          return Promise.reject(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' }));
        }
        return realEval(...args);
      };
      const spy = vi.spyOn(client, 'eval').mockImplementation(failRevokes);
      let reuse: request.Response;
      try {
        reuse = await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c1}`);
      } finally {
        spy.mockRestore();
      }
      // The revoke really was attempted (and failed), for exactly this user.
      expect(revokeAttempts).toEqual(['revoked:devtest-1001']);

      expect(reuse.status, reuse.text).toBe(503);
      expect(reuse.body).toEqual({ error: 'unavailable' });
      expect(String(reuse.headers['cache-control'] ?? '')).toMatch(/\bno-store\b/);
      const cleared = extractCookie(reuse.headers['set-cookie']);
      expect(cleared, 'a 503 on reuse must still clear the refresh cookie').not.toBeNull();
      expect(cleared!.value).toBe('');
      expect(cleared!.raw).toMatch(/\bMax-Age=0\b/i);
      expect(cleared!.raw).toMatch(/\bPath=\/auth\b/i);
      expect(reuse.text).not.toContain('ECONNREFUSED');

      // No cutoff was written (Redis "was down"), but the session is dead: REFRESH_REUSE, and c2 no longer works.
      expect(await redis.get('revoked:devtest-1001')).toBeNull();
      const sess = await asOwner(owner, fx.A.id, (c) =>
        c.query<{ revoke_reason: string | null }>(`SELECT revoke_reason::text FROM auth_sessions WHERE user_id = $1`, [fx.A.agent1.id]),
      );
      expect(sess.rows.map((r) => r.revoke_reason)).toEqual(['REFRESH_REUSE']);
      expect((await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c2}`)).status).toBe(401);
    });

    it('two concurrent refreshes -> one 200 and one 409 refresh_race, with no revocation', async () => {
      const l = await login(fx.A.agent1.email, fx.password);
      const c1 = extractCookie(l.headers['set-cookie'])!.value;

      const [resA, resB] = await Promise.all([
        request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c1}`),
        request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c1}`),
      ]);
      const statuses = [resA.status, resB.status].sort();
      expect(statuses).toEqual([200, 409]);
      const winner = resA.status === 200 ? resA : resB;
      const loser = resA.status === 409 ? resA : resB;
      expect(loser.body).toEqual({ error: 'refresh_race' });

      // Winner's rotated cookie still works (session was NOT revoked).
      const c2 = extractCookie(winner.headers['set-cookie'])!.value;
      const r2 = await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c2}`);
      expect(r2.status).toBe(200);
      // ...and nothing was revoked: no SIP cutoff, no revoked session (D10: a race is not reuse).
      expect(await redis.get('revoked:devtest-1001')).toBeNull();
      const sess = await asOwner(owner, fx.A.id, (c) =>
        c.query<{ revoked_at: Date | null }>(`SELECT revoked_at FROM auth_sessions WHERE user_id = $1`, [fx.A.agent1.id]),
      );
      expect(sess.rows).toHaveLength(1);
      expect(sess.rows[0]!.revoked_at).toBeNull();
    });

    // Spec 21 §12 "a refresh racing a logout (the revoked session wins)": whatever order the two land in, nothing
    // issued by the refresh survives the logout.
    it('refresh racing logout: the revoked session wins (any rotated cookie is dead afterwards)', async () => {
      const l = await login(fx.A.agent1.email, fx.password);
      const c1 = extractCookie(l.headers['set-cookie'])!.value;
      const [out, ref] = await Promise.all([
        request(app.getHttpServer()).post('/auth/logout').set(CSRF).set('Cookie', `azid_rt=${c1}`),
        request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c1}`),
      ]);
      expect(out.status).toBe(204);
      expect([200, 401, 409]).toContain(ref.status);
      const rotated = extractCookie(ref.headers['set-cookie'])?.value;
      if (ref.status === 200) {
        expect(rotated).toMatch(/^v1\./);
        const after = await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${rotated}`);
        expect(after.status, 'a cookie rotated during logout must be dead').toBe(401);
        const access = ref.body.accessToken as string;
        const creds = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${access}`);
        expect(creds.status, 'an access token issued during logout must fail the live-session check').toBe(401);
      }
      const sess = await asOwner(owner, fx.A.id, (c) =>
        c.query<{ revoke_reason: string | null }>(`SELECT revoke_reason::text FROM auth_sessions WHERE user_id = $1`, [fx.A.agent1.id]),
      );
      expect(sess.rows.map((r) => r.revoke_reason)).toEqual(['LOGOUT']);
    });

    // Spec 21 §6 logout: "If SIP revocation fails: 503 unavailable, but the session is still revoked and the cookie
    // still cleared." Login on the healthy app, log out through an app whose Redis is unreachable.
    it('logout with SIP revocation failing (Redis down) -> 503, but the session is revoked and the cookie cleared', async () => {
      const l = await login(fx.A.agent1.email, fx.password);
      expect(l.status).toBe(200);
      const c1 = extractCookie(l.headers['set-cookie'])!.value;

      vi.resetModules();
      applyApiTestEnv({ REDIS_URL: `redis://azid_api:${REDIS_API_PASSWORD}@127.0.0.1:1`, TRUST_PROXY_HOPS: '1' });
      const { validateEnv } = await import('../../src/config/env.schema.js');
      const { AppModule } = await import('../../src/app.module.js');
      const { configureApp } = await import('../../src/common/http/configure-app.js');
      const downEnv = validateEnv(process.env);
      const downMod = await Test.createTestingModule({ imports: [AppModule] }).compile();
      const downApp = downMod.createNestApplication();
      configureApp(downApp, downEnv);
      await downApp.init();
      try {
        const out = await request(downApp.getHttpServer()).post('/auth/logout').set(CSRF).set('Cookie', `azid_rt=${c1}`);
        expect(out.status).toBe(503);
        expect(out.body).toEqual({ error: 'unavailable' });
        expect(extractCookie(out.headers['set-cookie'])?.value).toBe('');
      } finally {
        await downApp.close();
        applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
      }
      const sess = await asOwner(owner, fx.A.id, (c) =>
        c.query<{ revoke_reason: string | null }>(`SELECT revoke_reason::text FROM auth_sessions WHERE user_id = $1`, [fx.A.agent1.id]),
      );
      expect(sess.rows.map((r) => r.revoke_reason)).toEqual(['LOGOUT']);
      expect((await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c1}`)).status).toBe(401);
    });

    it('refresh rate limit: the 61st refresh per IP within a minute -> 429 with Retry-After; another IP is unaffected', async () => {
      const refresh = (ip: string) =>
        request(app.getHttpServer())
          .post('/auth/refresh')
          .set({ ...CSRF, 'x-forwarded-for': ip })
          .set('Cookie', 'azid_rt=junk');
      for (let i = 0; i < 60; i++) {
        const r = await refresh('198.51.100.60');
        expect(r.status, `refresh ${i + 1}`).toBe(401);
      }
      const blocked = await refresh('198.51.100.60');
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({ error: 'rate_limited' });
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      // Positive control: the limit is per IP.
      expect((await refresh('198.51.100.61')).status).toBe(401);
    });

    it('forged tenant hint, garbage cookie, suspended user, and past absolute expiry', async () => {
      const l = await login(fx.A.agent1.email, fx.password);
      const c1 = extractCookie(l.headers['set-cookie'])!.value;
      const secretPart = c1.split('.')[2]!;

      // Forged tenant hint (tenant B UUID + tenant A secret) -> 401
      const forged = await request(app.getHttpServer())
        .post('/auth/refresh')
        .set(CSRF)
        .set('Cookie', `azid_rt=v1.${fx.B.id}.${secretPart}`);
      expect(forged.status).toBe(401);

      // Garbage cookie -> 401 + clearing Set-Cookie
      const garbage = await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', 'azid_rt=junk');
      expect(garbage.status).toBe(401);
      expect(extractCookie(garbage.headers['set-cookie'])?.value).toBe('');

      // User suspended after login -> 403 account_disabled + session revoked (USER_DISABLED)
      await asOwner(owner, fx.A.id, (c) => c.query(`UPDATE users SET status = 'SUSPENDED' WHERE id = $1`, [fx.A.agent1.id]));
      const susp = await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c1}`);
      expect(susp.status).toBe(403);
      expect(susp.body).toEqual({ error: 'account_disabled' });
      const sess = await asOwner(owner, fx.A.id, (c) =>
        c.query<{ revoke_reason: string | null }>(`SELECT revoke_reason::text FROM auth_sessions`),
      );
      expect(sess.rows[0]?.revoke_reason).toBe('USER_DISABLED');

      // Past absolute expiry -> 401
      const l2 = await login(fx.A.agent2.email, fx.password);
      const c2 = extractCookie(l2.headers['set-cookie'])!.value;
      await asOwner(owner, fx.A.id, (c) =>
        c.query(`UPDATE auth_sessions SET absolute_expires_at = now() - interval '1 second' WHERE user_id = $1`, [fx.A.agent2.id]),
      );
      const absExp = await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c2}`);
      expect(absExp.status).toBe(401);
    });

    it('logout: 204 + cleared cookie, old cookie 401, cutoff set, live-session check fails still-valid access token on credentials, no cookie 204, no CSRF 403', async () => {
      const l = await login(fx.A.agent1.email, fx.password);
      expect(l.status).toBe(200);
      const access = l.body.accessToken as string;
      const c1 = extractCookie(l.headers['set-cookie'])!.value;

      // Positive control: before logout the same access token gets credentials (so the 401 below is the live-session check).
      const credsBefore = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${access}`);
      expect(credsBefore.status, credsBefore.text).toBe(200);

      // Without CSRF -> 403, and the session is untouched (the refresh cookie still works afterwards is checked by the 204 path).
      expect((await request(app.getHttpServer()).post('/auth/logout')).status).toBe(403);
      expect(
        (await request(app.getHttpServer()).post('/auth/logout').set('Origin', TEST_WEB_ORIGIN).set('Cookie', `azid_rt=${c1}`)).status,
      ).toBe(403);
      expect(await redis.get('revoked:devtest-1001'), 'a CSRF-rejected logout must not revoke SIP').toBeNull();

      const before = Math.floor(Date.now() / 1000);
      const out = await request(app.getHttpServer()).post('/auth/logout').set(CSRF).set('Cookie', `azid_rt=${c1}`);
      const after = Math.floor(Date.now() / 1000);
      expect(out.status).toBe(204);
      expect(extractCookie(out.headers['set-cookie'])?.value).toBe('');

      // Old cookie on refresh -> 401
      expect((await request(app.getHttpServer()).post('/auth/refresh').set(CSRF).set('Cookie', `azid_rt=${c1}`)).status).toBe(401);

      // Cutoff ≈ now + SIP TTL (3600)
      const cutoff = Number(await redis.get('revoked:devtest-1001'));
      expect(cutoff).toBeGreaterThanOrEqual(before + 3600);
      expect(cutoff).toBeLessThanOrEqual(after + 3600);

      // Still-valid access token on GET /telephony/credentials -> 401 (live-session check)
      const creds = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${access}`);
      expect(creds.status).toBe(401);

      // Idempotent without cookie -> 204
      const noCookie = await request(app.getHttpServer()).post('/auth/logout').set(CSRF);
      expect(noCookie.status).toBe(204);
      expect(extractCookie(noCookie.headers['set-cookie'])?.value).toBe('');

      // Forged session id -> 401 on /telephony/credentials
      const badSid = await request(app.getHttpServer()).get('/telephony/credentials').set('Authorization', `Bearer ${randomUUID()}`);
      expect(badSid.status).toBe(401);
    });
  });
});
