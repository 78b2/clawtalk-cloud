// Sprint 4 tasks 4.8 & CDR view — Agent presence (Redis + /realtime) and RBAC-scoped CDR history (I).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AgentPresenceMessage, AgentPresenceRecord, CdrListResponse } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import { Subject } from 'rxjs';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { CallEventSource, type CallEvent } from '../../src/common/contracts/call-events.js';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };

async function loginBearer(app: INestApplication, email: string, password: string, ip = '198.51.100.20') {
  const res = await request(app.getHttpServer()).post('/auth/login').set({ ...CSRF, 'x-forwarded-for': ip }).send({ email, password });
  expect(res.status, `login ${email}: ${res.text}`).toBe(200);
  return res.body as { accessToken: string; user: { id: string; tenantId: string } };
}

function connectSocket(baseUrl: string, token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(`${baseUrl}/realtime`, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { origin: TEST_WEB_ORIGIN, 'x-forwarded-for': '198.51.100.51' },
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

describeRedis('4.8 Agent presence + RBAC CDR queries', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let baseUrl: string;
  let fx: AuthFixtures;
  const callEvents$ = new Subject<CallEvent>();

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);

    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');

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
      await clearFixtureRedisKeys(redis).catch(() => undefined);
      if (fx) {
        const presenceKeys = [fx.A, fx.B].flatMap((t) =>
          [t.agent1.id, t.agent2.id, t.supervisor.id, t.admin.id, t.superAdmin.id].map((id) => `presence:t:${t.id}:u:${id}`),
        );
        if (presenceKeys.length) await redis.del(...presenceKeys).catch(() => undefined);
      }
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await clearFixtureRedisKeys(redis);
    if (fx) {
      const presenceKeys = [fx.A, fx.B].flatMap((t) =>
        [t.agent1.id, t.agent2.id, t.supervisor.id, t.admin.id, t.superAdmin.id].map((id) => `presence:t:${t.id}:u:${id}`),
      );
      if (presenceKeys.length) await redis.del(...presenceKeys).catch(() => undefined);
    }
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
  });

  it('persists status in Redis, broadcasts agent.presence only inside the same tenant, and tracks active calls', async () => {
    const a1 = await loginBearer(app, fx.A.agent1.email, fx.password, '198.51.100.21');
    const a2 = await loginBearer(app, fx.A.agent2.email, fx.password, '198.51.100.22');
    const b1 = await loginBearer(app, fx.B.agent1.email, fx.password, '198.51.100.23');

    const sockA2 = await connectSocket(baseUrl, a2.accessToken);
    const sockB1 = await connectSocket(baseUrl, b1.accessToken);
    const receivedA2: AgentPresenceMessage[] = [];
    const receivedB1: AgentPresenceMessage[] = [];
    sockA2.on('agent.presence', (m: AgentPresenceMessage) => receivedA2.push(m));
    sockB1.on('agent.presence', (m: AgentPresenceMessage) => receivedB1.push(m));

    try {
      // Invalid status rejected
      expect(
        (
          await request(app.getHttpServer())
            .put('/agents/me/status')
            .set('Authorization', `Bearer ${a1.accessToken}`)
            .send({ status: 'LUNCH' })
        ).status,
      ).toBe(400);

      const put = await request(app.getHttpServer())
        .put('/agents/me/status')
        .set('Authorization', `Bearer ${a1.accessToken}`)
        .send({ status: 'BREAK' });
      expect(put.status).toBe(200);
      expect(put.body.status).toBe('BREAK');

      // Wait briefly for broadcast
      await new Promise((r) => setTimeout(r, 150));
      expect(receivedA2.some((m) => m.userId === fx.A.agent1.id && m.status === 'BREAK')).toBe(true);
      expect(receivedB1).toEqual([]);

      // Simulate active call event -> GET /agents/presence shows onCall=true
      const callId = randomUUID();
      callEvents$.next({
        type: 'call.started',
        tenantId: fx.A.id,
        callId,
        legId: callId,
        leg: 'A',
        sipUser: fx.A.agent1.sipUser!,
        caller: fx.A.agent1.sipUser!,
        destination: '9196',
        node: 'fs1',
        at: new Date(),
      });

      const listRes = await request(app.getHttpServer())
        .get('/agents/presence')
        .set('Authorization', `Bearer ${a2.accessToken}`);
      expect(listRes.status).toBe(200);
      const list = listRes.body as AgentPresenceRecord[];
      expect(list.every((r) => !r.sipUser?.startsWith(fx.B.slug))).toBe(true);
      const a1Row = list.find((r) => r.userId === fx.A.agent1.id)!;
      expect(a1Row.status).toBe('BREAK');
      expect(a1Row.onCall).toBe(true);

      // Hang up cleans onCall
      callEvents$.next({
        type: 'call.hungup',
        tenantId: fx.A.id,
        callId,
        legId: callId,
        leg: 'A',
        sipUser: fx.A.agent1.sipUser!,
        caller: fx.A.agent1.sipUser!,
        destination: '9196',
        node: 'fs1',
        at: new Date(),
        cause: 'NORMAL_CLEARING',
        startedAt: new Date(Date.now() - 5000),
        answeredAt: new Date(Date.now() - 4000),
        endedAt: new Date(),
        billsec: 4,
      });
      const after = (
        await request(app.getHttpServer()).get('/agents/presence').set('Authorization', `Bearer ${a2.accessToken}`)
      ).body as AgentPresenceRecord[];
      expect(after.find((r) => r.userId === fx.A.agent1.id)!.onCall).toBe(false);
    } finally {
      sockA2.close();
      sockB1.close();
    }
  });

  it('GET /calls/cdrs scopes AGENT to own legs and SUPERVISOR+ to all tenant legs (zero cross-tenant leakage)', async () => {
    const callA = randomUUID();
    const legA1 = callA;
    const legA2 = randomUUID();
    const callB = randomUUID();
    const now = new Date();

    await asOwner(owner, fx.A.id, async (c) => {
      await c.query(
        `INSERT INTO cdrs (tenant_id, call_id, leg_uuid, leg, user_id, sip_user, caller_number, destination_number, disposition, started_at, answered_at, ended_at, billsec, hangup_cause, fs_node)
         VALUES
           ($1, $2, $3, 'A', $4, $5, $5, '1002', 'ANSWERED', $8, $8, $9, 5, 'NORMAL_CLEARING', 'fs1'),
           ($1, $2, $6, 'B', $7, $10, $5, '1002', 'BUSY', $8, NULL, $9, 0, 'USER_BUSY', 'fs1')`,
        [fx.A.id, callA, legA1, fx.A.agent1.id, fx.A.agent1.sipUser, legA2, fx.A.agent2.id, now, now, fx.A.agent2.sipUser],
      );
    });
    await asOwner(owner, fx.B.id, async (c) => {
      await c.query(
        `INSERT INTO cdrs (tenant_id, call_id, leg_uuid, leg, user_id, sip_user, caller_number, destination_number, disposition, started_at, answered_at, ended_at, billsec, hangup_cause, fs_node)
         VALUES ($1, $2, $2, 'A', $3, $4, $4, '9196', 'ANSWERED', $5, $5, $5, 10, 'NORMAL_CLEARING', 'fs1')`,
        [fx.B.id, callB, fx.B.agent1.id, fx.B.agent1.sipUser, now],
      );
    });

    const agent1 = await loginBearer(app, fx.A.agent1.email, fx.password, '198.51.100.24');
    const sup = await loginBearer(app, fx.A.supervisor.email, fx.password, '198.51.100.25');

    const agentRes = await request(app.getHttpServer())
      .get('/calls/cdrs')
      .set('Authorization', `Bearer ${agent1.accessToken}`);
    expect(agentRes.status).toBe(200);
    const agentBody = agentRes.body as CdrListResponse;
    expect(agentBody.total).toBe(1);
    expect(agentBody.items[0]!.legId).toBe(legA1);

    const supRes = await request(app.getHttpServer())
      .get('/calls/cdrs')
      .set('Authorization', `Bearer ${sup.accessToken}`);
    expect(supRes.status).toBe(200);
    const supBody = supRes.body as CdrListResponse;
    expect(supBody.total).toBe(2);
    expect(supBody.items.every((c) => c.callId === callA)).toBe(true);

    const filtered = await request(app.getHttpServer())
      .get('/calls/cdrs?disposition=BUSY')
      .set('Authorization', `Bearer ${sup.accessToken}`);
    expect(filtered.status).toBe(200);
    expect((filtered.body as CdrListResponse).total).toBe(1);
    expect((filtered.body as CdrListResponse).items[0]!.legId).toBe(legA2);
  });
});
