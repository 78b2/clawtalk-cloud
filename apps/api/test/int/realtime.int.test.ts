// Spec 21 §6, D23 & §11.2 — `/realtime` socket.io gateway (I, socket.io-client in Node).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { CallEventMessage } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import { Subject } from 'rxjs';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { CallEvent } from '../../src/common/contracts/call-events.js';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';
import { baseClaims, mint } from '../helpers/jwt.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };

// Rate-limit counters AND the revocation cutoffs this file's logouts write: the Redis is the shared stack one, so a
// leftover `revoked:devtest-1001` would make later smoke/E2E calls with that fixture fail with 403. Exact keys only
// (helpers/redis-keys.ts): a `revoked:` pattern would also delete the smoke suite's own random keys.
const clearRateLimits = clearFixtureRedisKeys;

function connectSocket(
  baseUrl: string,
  opts: { token?: string; ip?: string; origin?: string; transports?: Array<'websocket' | 'polling'> } = {},
): Promise<{ socket?: Socket; error?: Error }> {
  return new Promise((resolve) => {
    const socket = io(`${baseUrl}/realtime`, {
      transports: opts.transports ?? ['websocket'],
      reconnection: false,
      extraHeaders: {
        origin: opts.origin ?? TEST_WEB_ORIGIN,
        'x-forwarded-for': opts.ip ?? '198.51.100.1',
      },
      auth: opts.token !== undefined ? { token: opts.token } : {},
    });
    const timer = setTimeout(() => {
      socket.close();
      resolve({ error: new Error('connect timeout') });
    }, 5_000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve({ socket });
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      socket.close();
      resolve({ error: err });
    });
  });
}

describeRedis('3 /realtime gateway (D23)', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let baseUrl: string;
  let fx: AuthFixtures;
  const callEvents$ = new Subject<CallEvent>();

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearRateLimits(redis);

    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { CallEventSource } = await import('../../src/common/contracts/call-events.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CallEventSource)
      .useValue({ events$: callEvents$.asObservable(), liveLegs$: new Subject() })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
    const addr = (app.getHttpServer() as Server).address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (redis) {
      await clearRateLimits(redis).catch(() => undefined);
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await clearRateLimits(redis);
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
  });

  async function loginAs(email: string, ip = '198.51.100.2') {
    const r = await request(app.getHttpServer())
      .post('/auth/login')
      .set({ ...CSRF, 'x-forwarded-for': ip })
      .send({ email, password: fx.password });
    expect(r.status, r.text).toBe(200);
    const rawSetCookie = r.headers['set-cookie'];
    const cookies = Array.isArray(rawSetCookie) ? rawSetCookie : rawSetCookie ? [rawSetCookie] : [];
    return {
      accessToken: r.body.accessToken as string,
      cookies,
      sid: JSON.parse(Buffer.from((r.body.accessToken as string).split('.')[1]!, 'base64url').toString('utf8')).sid as string,
    };
  }

  it('rejects missing token, refresh-typed token, revoked session, and polling transport', async () => {
    expect((await connectSocket(baseUrl, { ip: '198.51.100.10' })).error?.message).toBe('unauthorized');

    const refreshTok = mint.refreshTyp(baseClaims({ sub: fx.A.agent1.id, tenantId: fx.A.id }));
    expect((await connectSocket(baseUrl, { token: refreshTok, ip: '198.51.100.11' })).error?.message).toBe('unauthorized');

    const { accessToken, cookies } = await loginAs(fx.A.agent1.email);
    await request(app.getHttpServer()).post('/auth/logout').set(CSRF).set('Cookie', cookies).expect(204);
    expect((await connectSocket(baseUrl, { token: accessToken, ip: '198.51.100.12' })).error?.message).toBe('unauthorized');

    const live = await loginAs(fx.A.agent2.email);
    const polling = await connectSocket(baseUrl, { token: live.accessToken, ip: '198.51.100.13', transports: ['polling'] });
    expect(polling.error).toBeDefined();
  });

  it('routes `call.event` for `devtest-1001` ONLY to `devtest-1001` and `devtest` supervisors, never `devtest-1002` or `devother`', async () => {
    const a1 = await loginAs(fx.A.agent1.email, '198.51.100.20');
    const a2 = await loginAs(fx.A.agent2.email, '198.51.100.21');
    const aSup = await loginAs(fx.A.supervisor.email, '198.51.100.22');
    const b1 = await loginAs(fx.B.agent1.email, '198.51.100.23');
    const bSup = await loginAs(fx.B.supervisor.email, '198.51.100.24');

    const conns = await Promise.all([
      connectSocket(baseUrl, { token: a1.accessToken, ip: '198.51.100.20' }),
      connectSocket(baseUrl, { token: a2.accessToken, ip: '198.51.100.21' }),
      connectSocket(baseUrl, { token: aSup.accessToken, ip: '198.51.100.22' }),
      connectSocket(baseUrl, { token: b1.accessToken, ip: '198.51.100.23' }),
      connectSocket(baseUrl, { token: bSup.accessToken, ip: '198.51.100.24' }),
    ]);
    for (const c of conns) expect(c.error).toBeUndefined();
    const [sA1, sA2, sASup, sB1, sBSup] = conns.map((c) => c.socket!);
    try {
      const got = new Map<Socket, CallEventMessage[]>([
        [sA1!, []],
        [sA2!, []],
        [sASup!, []],
        [sB1!, []],
        [sBSup!, []],
      ]);
      for (const [sock, list] of got) sock.on('call.event', (ev: CallEventMessage) => list.push(ev));

      const callId = randomUUID();
      callEvents$.next({
        type: 'call.started',
        tenantId: fx.A.id,
        callId,
        legId: callId,
        leg: 'A',
        sipUser: 'devtest-1001',
        caller: 'devtest-1001',
        destination: '9196',
        node: '127.0.0.1:8021',
        at: new Date(),
      });

      await new Promise((r) => setTimeout(r, 300));
      expect(got.get(sA1!)).toHaveLength(1);
      expect(got.get(sASup!)).toHaveLength(1);
      expect(got.get(sA2!)).toEqual([]);
      expect(got.get(sB1!)).toEqual([]);
      expect(got.get(sBSup!)).toEqual([]);
    } finally {
      for (const s of [sA1, sA2, sASup, sB1, sBSup]) s?.close();
    }
  });

  it('logout emits `session.revoked` and disconnects within 1 s', async () => {
    const a1 = await loginAs(fx.A.agent1.email, '198.51.100.30');
    const { socket } = await connectSocket(baseUrl, { token: a1.accessToken, ip: '198.51.100.30' });
    expect(socket).toBeDefined();
    try {
      const order: string[] = [];
      const revoked = new Promise<{ reason: string }>((resolve) =>
        socket!.once('session.revoked', (m: { reason: string }) => {
          order.push('session.revoked');
          resolve(m);
        }),
      );
      let start = 0;
      const disconnected = new Promise<number>((resolve) => {
        socket!.once('disconnect', () => {
          order.push('disconnect');
          resolve(Date.now() - start);
        });
      });
      // Positive control: the socket is live before logout (nothing delivered or dropped yet).
      expect(socket!.connected).toBe(true);
      start = Date.now();
      await request(app.getHttpServer()).post('/auth/logout').set(CSRF).set('Cookie', a1.cookies).expect(204);
      expect(await revoked).toEqual({ reason: 'LOGOUT' });
      expect(await disconnected).toBeLessThan(1_000);
      // §6: `session.revoked` is sent BEFORE the server disconnects the socket.
      expect(order).toEqual(['session.revoked', 'disconnect']);
    } finally {
      socket?.close();
    }
  });

  it('disconnects automatically when a short-lived (2 s) access token reaches `exp`', async () => {
    const a1 = await loginAs(fx.A.agent1.email, '198.51.100.31');
    const now = Math.floor(Date.now() / 1000);
    const shortTok = mint.valid(baseClaims({ sub: fx.A.agent1.id, tenantId: fx.A.id, role: 'AGENT', sid: a1.sid, iat: now, exp: now + 2 }));
    const { socket, error } = await connectSocket(baseUrl, { token: shortTok, ip: '198.51.100.31' });
    expect(error).toBeUndefined();
    try {
      const disconnected = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), 4_000);
        socket!.once('disconnect', () => {
          clearTimeout(t);
          resolve(true);
        });
      });
      expect(disconnected).toBe(true);
    } finally {
      socket?.close();
    }
  });

  it('refuses the 6th socket for one user (`too_many_connections`) and the 31st handshake/min/IP (`rate_limited`)', async () => {
    const a1 = await loginAs(fx.A.agent1.email, '198.51.100.40');
    const open: Socket[] = [];
    try {
      for (let i = 0; i < 5; i++) {
        const c = await connectSocket(baseUrl, { token: a1.accessToken, ip: `198.51.100.${40 + i}` });
        expect(c.error, `socket ${i + 1}`).toBeUndefined();
        open.push(c.socket!);
      }
      const sixth = await connectSocket(baseUrl, { token: a1.accessToken, ip: '198.51.100.49' });
      expect(sixth.error?.message).toBe('too_many_connections');
    } finally {
      for (const s of open) s.close();
    }

    // 30 handshakes from one IP (disconnected cleanly) -> 31st -> rate_limited
    const floodIp = '198.51.100.99';
    for (let i = 0; i < 30; i++) {
      const r = await connectSocket(baseUrl, { token: 'invalid', ip: floodIp });
      expect(r.error?.message, `handshake ${i + 1}`).toBe('unauthorized');
    }
    const blocked = await connectSocket(baseUrl, { token: a1.accessToken, ip: floodIp });
    expect(blocked.error?.message).toBe('rate_limited');
  });
});
