// Spec 25 (Sprint 7 tasks 7.5-7.7): supervisor listen / whisper / barge over HTTP. RBAC (SUPERVISOR+), tenant
// isolation, "only an agent on an answered call", the exact ESL commands, the 503 path and the audit line.
// The ESL bridge is replaced: call events are pushed through a Subject and `bgapi` is a mock that records commands.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Logger, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { Subject } from 'rxjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { CallEvent, LiveLegs } from '../../src/common/contracts/call-events.js';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, insertExtension, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_FS_ESL_PASSWORD, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };
const NODE = '127.0.0.1:8021';
const SUP_SIP = 'devtest-1100';
const DIAL = `sofia/internal/${SUP_SIP}@azidtalk.local;fs_path=sip:10.0.10.10:5060`;
const AUDIT = 'supervisor.intervention';

type Mode = 'listen' | 'whisper' | 'barge';

describeRedis('Sprint 7 supervisor controls (spec 25)', () => {
  const callEvents$ = new Subject<CallEvent>();
  const liveLegs$ = new Subject<LiveLegs>();
  const bgapi = vi.fn<(node: string, cmd: string) => Promise<string>>(async () => '+OK Job-UUID: 1');
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let ip = 1;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    // FS_ESL_NODES enables the outbound ESL server too: an ephemeral port, never the shared dev 8040.
    applyApiTestEnv({
      REDIS_URL,
      TRUST_PROXY_HOPS: '1',
      FS_ESL_NODES: NODE,
      FS_ESL_PASSWORD: TEST_FS_ESL_PASSWORD,
      OUTBOUND_ESL_PORT: '0',
    });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { EslBridgeService } = await import('../../src/modules/telephony/esl/esl-bridge.service.js');
    const { CallEventSource } = await import('../../src/common/contracts/call-events.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EslBridgeService)
      .useValue({ events$: callEvents$, liveLegs$, api: vi.fn(async () => ''), bgapi })
      .overrideProvider(CallEventSource)
      .useValue({ events$: callEvents$, liveLegs$ })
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
    bgapi.mockClear();
    bgapi.mockImplementation(async () => '+OK Job-UUID: 1');
    await clearFixtureRedisKeys(redis);
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    // The supervisor has a softphone: the originate dials it through Kamailio.
    await asOwner(owner, fx.A.id, (c) =>
      insertExtension(c, {
        id: randomUUID(),
        tenantId: fx.A.id,
        userId: fx.A.supervisor.id,
        extensionNumber: '1100',
        sipUser: SUP_SIP,
        tenantSlug: fx.A.slug,
      }),
    );
  });

  async function login(email: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .set({ ...CSRF, 'x-forwarded-for': `198.51.100.${(ip++ % 200) + 1}` })
      .send({ email, password: fx.password });
    expect(res.status, res.text).toBe(200);
    return (res.body as { accessToken: string }).accessToken;
  }

  const act = (token: string, targetUserId: string, mode: Mode) =>
    request(app.getHttpServer()).post(`/supervisor/agents/${targetUserId}/${mode}`).set('Authorization', `Bearer ${token}`);

  /** A channel event on the bridge, as the ESL bridge would publish it (tenant from the slug, SIP User on the agent leg). */
  function ev(type: 'call.started' | 'call.answered' | 'call.hungup', legId: string, over: Partial<CallEvent> = {}): CallEvent {
    const base = {
      tenantId: fx.A.id,
      callId: legId,
      legId,
      leg: 'A' as const,
      sipUser: 'devtest-1001',
      caller: '15550100',
      destination: '9001',
      node: NODE,
      at: new Date(),
      ...over,
    };
    if (type === 'call.hungup') {
      return { ...base, type, cause: 'NORMAL_CLEARING', startedAt: new Date(), answeredAt: new Date(), endedAt: new Date(), billsec: 3 };
    }
    return { ...base, type };
  }

  it('RBAC: an Agent is refused with 403 and an anonymous caller with 401; no ESL command is sent', async () => {
    const agent = await login(fx.A.agent2.email);
    callEvents$.next(ev('call.answered', randomUUID()));
    for (const mode of ['listen', 'whisper', 'barge'] as const) {
      await act(agent, fx.A.agent1.id, mode).expect(403);
      await request(app.getHttpServer()).post(`/supervisor/agents/${fx.A.agent1.id}/${mode}`).expect(401);
    }
    expect(bgapi).not.toHaveBeenCalled();
  });

  it('listen, whisper and barge send the matching ESL command for an answered agent leg, dialling the supervisor through Kamailio', async () => {
    const leg = randomUUID();
    callEvents$.next(ev('call.started', leg));
    callEvents$.next(ev('call.answered', leg));
    const sup = await login(fx.A.supervisor.email);

    for (const mode of ['listen', 'whisper', 'barge'] as const) {
      const res = await act(sup, fx.A.agent1.id, mode).expect(202);
      expect(res.body).toEqual({ action: mode, targetUserId: fx.A.agent1.id });
    }
    expect(bgapi.mock.calls.map(([node, cmd]) => [node, cmd])).toEqual([
      [NODE, `originate {eavesdrop_indicate_failed=true,eavesdrop_enable_dtmf=false}${DIAL} &eavesdrop(${leg})`],
      [NODE, `originate {eavesdrop_indicate_failed=true,eavesdrop_enable_dtmf=false,eavesdrop_whisper_bleg=true}${DIAL} &eavesdrop(${leg})`],
      [NODE, `originate ${DIAL} &three_way(${leg})`],
    ]);
  });

  it('refuses an agent who is idle, still ringing, hung up, or whose leg a reconnect no longer lists (409)', async () => {
    const sup = await login(fx.A.supervisor.email);
    await act(sup, fx.A.agent1.id, 'listen').expect(409, { error: 'agent_not_on_call' });

    const leg = randomUUID();
    callEvents$.next(ev('call.started', leg));
    await act(sup, fx.A.agent1.id, 'whisper').expect(409, { error: 'agent_not_on_call' });

    callEvents$.next(ev('call.answered', leg));
    await act(sup, fx.A.agent1.id, 'barge').expect(202);

    callEvents$.next(ev('call.hungup', leg));
    await act(sup, fx.A.agent1.id, 'listen').expect(409, { error: 'agent_not_on_call' });

    // A duplicate answer after the hangup must not revive the leg.
    callEvents$.next(ev('call.answered', leg));
    await act(sup, fx.A.agent1.id, 'listen').expect(409, { error: 'agent_not_on_call' });

    const other = randomUUID();
    callEvents$.next(ev('call.answered', other));
    liveLegs$.next({ node: NODE, legIds: new Set<string>() });
    await act(sup, fx.A.agent1.id, 'listen').expect(409, { error: 'agent_not_on_call' });

    expect(bgapi).toHaveBeenCalledTimes(1);
  });

  it("another tenant's agent is not found, even while that agent is on a call (404)", async () => {
    const leg = randomUUID();
    callEvents$.next(ev('call.answered', leg, { tenantId: fx.B.id, sipUser: 'devother-1001' }));
    const sup = await login(fx.A.supervisor.email);
    await act(sup, fx.B.agent1.id, 'listen').expect(404, { error: 'not_found' });
    expect(bgapi).not.toHaveBeenCalled();
  });

  it('only an Agent with a softphone can be the target: a Supervisor or an Admin answers 404', async () => {
    const leg = randomUUID();
    callEvents$.next(ev('call.answered', leg, { sipUser: null }));
    const sup = await login(fx.A.supervisor.email);
    await act(sup, fx.A.supervisor.id, 'listen').expect(404, { error: 'not_found' });
    await act(sup, fx.A.admin.id, 'listen').expect(404, { error: 'not_found' });
    expect(bgapi).not.toHaveBeenCalled();
  });

  it('a supervisor without a softphone extension cannot intervene (409)', async () => {
    const leg = randomUUID();
    callEvents$.next(ev('call.answered', leg));
    const admin = await login(fx.A.admin.email);
    await act(admin, fx.A.agent1.id, 'listen').expect(409, { error: 'no_supervisor_extension' });
    expect(bgapi).not.toHaveBeenCalled();
  });

  it('an ESL failure answers 503 and never reports success', async () => {
    const leg = randomUUID();
    callEvents$.next(ev('call.answered', leg));
    const sup = await login(fx.A.supervisor.email);
    bgapi.mockRejectedValueOnce(new Error('ESL not connected'));
    await act(sup, fx.A.agent1.id, 'listen').expect(503, { error: 'unavailable' });
  });

  it('every attempt writes one audit line with ids only, never a SIP User, a number or an e-mail', async () => {
    const spy = vi.spyOn(Logger.prototype, 'log');
    try {
      const leg = randomUUID();
      callEvents$.next(ev('call.answered', leg));
      const sup = await login(fx.A.supervisor.email);
      await act(sup, fx.A.agent1.id, 'whisper').expect(202);
      await act(sup, fx.A.agent2.id, 'listen').expect(409, { error: 'agent_not_on_call' });

      const lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(AUDIT));
      expect(lines).toHaveLength(2);
      const [started, refused] = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(started).toMatchObject({
        event: AUDIT,
        mode: 'whisper',
        outcome: 'started',
        tenantId: fx.A.id,
        supervisorUserId: fx.A.supervisor.id,
        targetUserId: fx.A.agent1.id,
        legId: leg,
      });
      expect(refused).toMatchObject({ event: AUDIT, mode: 'listen', outcome: 'refused', reason: 'agent_not_on_call', targetUserId: fx.A.agent2.id });
      for (const line of lines) {
        expect(line).not.toContain(SUP_SIP);
        expect(line).not.toContain('devtest-1001');
        expect(line).not.toContain(fx.A.supervisor.email);
        expect(line).not.toContain('15550100');
      }
    } finally {
      spy.mockRestore();
    }
  });
});
