// Sprint 7 task 7.8 (D22): historical reports on ClickHouse, fed by the CDR outbox. Integration: Postgres (FORCE RLS),
// ClickHouse 26.3 over HTTP, and the in-process API (RBAC and tenant isolation). The numbers in the report tests are a
// hand count of the dataset below, written out in the test, not computed from the code under test.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { Subject, NEVER } from 'rxjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { insertLiveSession, seedAuthFixtures, type AuthFixtures, type AuthTenantFixture } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { applyApiTestEnv, describeDb, repoRoot } from '../helpers/env.js';
import { baseClaims, mint } from '../helpers/jwt.js';
import type { CallHungUp as CallHungUpEvent } from '../../src/common/contracts/index.js';

const waitUntil = async (fn: () => Promise<boolean> | boolean, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs} ms`);
};

/** The dev ClickHouse credentials come from the repo-root .env (never printed). Same policy as the DB helpers. */
function clickHouseTestEnv(): Record<string, string> {
  const file = path.join(repoRoot, '.env');
  const parsed = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  return {
    CLICKHOUSE_URL: process.env.TEST_CLICKHOUSE_URL ?? 'http://127.0.0.1:8123',
    CLICKHOUSE_USER: parsed.CLICKHOUSE_USER ?? 'azid',
    CLICKHOUSE_PASSWORD: parsed.CLICKHOUSE_PASSWORD ?? '',
  };
}

interface VolumeBody {
  buckets: Array<{ bucket: string; calls: number; answered: number; unanswered: number; talkSec: number }>;
}
interface PeakBody {
  hours: Array<{ hour: number; calls: number; answered: number }>;
}

/** A call leg as the CDR writer receives it (CHANNEL_HANGUP_COMPLETE). */
function leg(p: {
  tenant: AuthTenantFixture;
  callId: string;
  legId?: string;
  leg?: 'A' | 'B';
  sipUser: string | null;
  start: string;
  answer: string | null;
  end: string;
  billsec: number;
  cause: string;
}): CallHungUpEvent {
  const legId = p.legId ?? p.callId;
  return {
    type: 'call.hungup',
    tenantId: p.tenant.id,
    callId: p.callId,
    legId,
    leg: p.leg ?? 'A',
    sipUser: p.sipUser,
    caller: p.sipUser,
    destination: '1002',
    node: 'fs-test:8021',
    at: new Date(p.end),
    startedAt: new Date(p.start),
    answeredAt: p.answer === null ? null : new Date(p.answer),
    endedAt: new Date(p.end),
    billsec: p.billsec,
    cause: p.cause,
  };
}

describeDb('7.8 reports and the CDR outbox (D22)', () => {
  let owner: PgPool;
  let fx: AuthFixtures;
  let source: Subject<CallHungUpEvent>;
  let writerModule: TestingModule;
  let api: INestApplication;

  // Hand-counted dataset (UTC). A = devtest, B = devother. Dates: Mon 2026-11-30, Tue 2026-12-01, Wed 2026-12-02.
  const A1 = randomUUID(); // 11-30 09:15, agent 1001, answered 60 s
  const A2 = randomUUID(); // 11-30 10:00, agent 1002, no answer
  const A3 = randomUUID(); // 12-01 14:30, agent 1001, answered 180 s
  const A4 = randomUUID(); // 12-01 14:45, no extension, busy
  const A5 = randomUUID(); // 12-02 09:05, agent 1002, answered 30 s
  const A6 = randomUUID(); // 12-02 09:20, agent 1002, caller hung up
  const B1 = randomUUID(); // devother 12-01 10:00, agent 1001, answered 10 s
  const B2 = randomUUID(); // devother 12-01 11:00, rejected

  async function emitDataset(): Promise<void> {
    const A = fx.A;
    const B = fx.B;
    source.next(leg({ tenant: A, callId: A1, sipUser: 'devtest-1001', start: '2026-11-30T09:15:00Z', answer: '2026-11-30T09:15:05Z', end: '2026-11-30T09:16:05Z', billsec: 60, cause: 'NORMAL_CLEARING' }));
    // The B leg of A1: answered, but no SIP user, so it has no agent. Excluded from volume and agents (leg = 'A').
    source.next(leg({ tenant: A, callId: A1, legId: randomUUID(), leg: 'B', sipUser: null, start: '2026-11-30T09:15:05Z', answer: '2026-11-30T09:15:05Z', end: '2026-11-30T09:16:05Z', billsec: 60, cause: 'NORMAL_CLEARING' }));
    source.next(leg({ tenant: A, callId: A2, sipUser: 'devtest-1002', start: '2026-11-30T10:00:00Z', answer: null, end: '2026-11-30T10:00:20Z', billsec: 0, cause: 'NO_ANSWER' }));
    source.next(leg({ tenant: A, callId: A3, sipUser: 'devtest-1001', start: '2026-12-01T14:30:00Z', answer: '2026-12-01T14:30:03Z', end: '2026-12-01T14:33:03Z', billsec: 180, cause: 'NORMAL_CLEARING' }));
    source.next(leg({ tenant: A, callId: A4, sipUser: null, start: '2026-12-01T14:45:00Z', answer: null, end: '2026-12-01T14:45:04Z', billsec: 0, cause: 'USER_BUSY' }));
    source.next(leg({ tenant: A, callId: A5, sipUser: 'devtest-1002', start: '2026-12-02T09:05:00Z', answer: '2026-12-02T09:05:10Z', end: '2026-12-02T09:05:40Z', billsec: 30, cause: 'NORMAL_CLEARING' }));
    source.next(leg({ tenant: A, callId: A6, sipUser: 'devtest-1002', start: '2026-12-02T09:20:00Z', answer: null, end: '2026-12-02T09:20:09Z', billsec: 0, cause: 'ORIGINATOR_CANCEL' }));
    source.next(leg({ tenant: B, callId: B1, sipUser: 'devother-1001', start: '2026-12-01T10:00:00Z', answer: '2026-12-01T10:00:02Z', end: '2026-12-01T10:00:12Z', billsec: 10, cause: 'NORMAL_CLEARING' }));
    source.next(leg({ tenant: B, callId: B2, sipUser: 'devother-1001', start: '2026-12-01T11:00:00Z', answer: null, end: '2026-12-01T11:00:03Z', billsec: 0, cause: 'CALL_REJECTED' }));
    // 9 CDR rows in total: A has 7 legs, B has 2.
    await waitUntil(async () => (await countCdrs(fx.A.id)) === 7 && (await countCdrs(fx.B.id)) === 2);
  }

  function countCdrs(tenantId: string): Promise<number> {
    return asOwner(owner, tenantId, async (c) => Number((await c.query('SELECT count(*)::int AS n FROM cdrs')).rows[0].n));
  }

  async function clickHouseCount(tenantId: string): Promise<number> {
    const rows = await clickhouse().queryJsonEachRow(
      'SELECT count() AS n FROM azidtalk_analytics.cdrs FINAL WHERE tenant_id = {tenant_id:UUID} FORMAT JSONEachRow',
      { tenant_id: tenantId },
      (r) => Number((r as { n: string }).n),
    );
    return rows[0] ?? 0;
  }

  let clickhouseClient: import('../../src/modules/outbox/clickhouse.js').ClickHouseClient | null = null;
  function clickhouse() {
    if (!clickhouseClient) throw new Error('ClickHouse client not booted');
    return clickhouseClient;
  }

  async function buildRelay(clock: () => number) {
    const { OutboxRelay } = await import('../../src/modules/outbox/outbox-relay.js');
    const { ClickHouseCdrSink } = await import('../../src/modules/outbox/clickhouse.js');
    const { PgCdrOutboxStore } = await import('../../src/modules/calls/cdr-outbox.store.js');
    const { PrismaService } = await import('../../src/database/prisma.service.js');
    const prisma = writerModule.get(PrismaService);
    return new OutboxRelay({ store: new PgCdrOutboxStore(prisma), sink: new ClickHouseCdrSink(clickhouse()), clock });
  }

  /** Runs the relay until a sweep delivers nothing and fails nothing. */
  async function drain(relay: { runOnce(): Promise<{ delivered: number; failed: number }> }): Promise<void> {
    for (let i = 0; i < 50; i++) {
      const r = await relay.runOnce();
      if (r.delivered === 0 && r.failed === 0) return;
    }
    throw new Error('relay did not settle');
  }

  async function bootApi(env: Record<string, string>): Promise<INestApplication> {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      const { validateEnv } = await import('../../src/config/env.schema.js');
      const validated = validateEnv(process.env);
      const { AppModule } = await import('../../src/app.module.js');
      const { configureApp } = await import('../../src/common/http/configure-app.js');
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
      const app = moduleRef.createNestApplication();
      configureApp(app, validated);
      await app.init();
      return app;
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  async function bearer(tenantId: string, userId: string, role: string): Promise<string> {
    const sid = await insertLiveSession(owner, tenantId, userId);
    return `Bearer ${mint.valid(baseClaims({ sub: userId, tenantId, role, sid }))}`;
  }

  beforeAll(async () => {
    owner = ownerPool();
    applyApiTestEnv({ ...clickHouseTestEnv(), OUTBOX_RELAY_ENABLED: 'false' });
    const { ClickHouseClient } = await import('../../src/modules/outbox/clickhouse.js');
    clickhouseClient = new ClickHouseClient({
      config: { url: process.env.CLICKHOUSE_URL!, user: process.env.CLICKHOUSE_USER!, password: process.env.CLICKHOUSE_PASSWORD! },
    });
    await clickhouse().ensureSchema();

    const { AppConfigModule } = await import('../../src/config/config.module.js');
    const { DatabaseModule } = await import('../../src/database/database.module.js');
    const { CdrWriter } = await import('../../src/modules/calls/cdr-writer.service.js');
    const { CallEventSource } = await import('../../src/common/contracts/index.js');
    source = new Subject<CallHungUpEvent>();
    writerModule = await Test.createTestingModule({
      imports: [AppConfigModule, DatabaseModule],
      providers: [CdrWriter, { provide: CallEventSource, useValue: { events$: source.asObservable(), liveLegs$: NEVER } }],
    }).compile();
    await writerModule.init();

    api = await bootApi({ ...clickHouseTestEnv(), OUTBOX_RELAY_ENABLED: 'false' });
  }, 120_000);

  beforeEach(async () => {
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    await clickhouse().command('TRUNCATE TABLE IF EXISTS azidtalk_analytics.cdrs');
  });

  afterAll(async () => {
    await api?.close();
    await writerModule?.close();
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  it('writes one outbox row in the same transaction as every CDR: when the outbox insert fails, the CDR rolls back too', async () => {
    const { CdrWriter } = await import('../../src/modules/calls/cdr-writer.service.js');
    const writer = writerModule.get(CdrWriter);
    const good = randomUUID();
    const poison = randomUUID();
    await owner.query(`CREATE OR REPLACE FUNCTION public.__test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.payload->>'billsec' = '777' THEN RAISE EXCEPTION 'injected outbox failure'; END IF; RETURN NEW; END $$`);
    await owner.query(`CREATE TRIGGER __test_fail_outbox BEFORE INSERT ON cdr_outbox FOR EACH ROW EXECUTE FUNCTION public.__test_fail_outbox()`);
    try {
      source.next(leg({ tenant: fx.A, callId: good, sipUser: 'devtest-1001', start: '2026-12-02T08:00:00Z', answer: '2026-12-02T08:00:01Z', end: '2026-12-02T08:00:06Z', billsec: 5, cause: 'NORMAL_CLEARING' }));
      source.next(leg({ tenant: fx.A, callId: poison, sipUser: 'devtest-1001', start: '2026-12-02T08:10:00Z', answer: '2026-12-02T08:10:01Z', end: '2026-12-02T08:10:06Z', billsec: 777, cause: 'NORMAL_CLEARING' }));
      await waitUntil(() => writer.stats.droppedDbError >= 1 && writer.stats.written >= 1, 20_000);

      const { PrismaService } = await import('../../src/database/prisma.service.js');
      const prisma = writerModule.get(PrismaService);
      const cdrs = await prisma.withTenant(fx.A.id, (tx) => tx.cdr.findMany({ select: { id: true, callId: true, billsec: true } }));
      const outbox = await prisma.withTenant(fx.A.id, (tx) => tx.cdrOutbox.findMany({ select: { cdrId: true, payload: true } }));

      expect(cdrs.map((c) => c.callId)).toEqual([good]);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]!.cdrId).toBe(cdrs[0]!.id);
      expect((outbox[0]!.payload as { billsec: number }).billsec).toBe(5);
    } finally {
      await owner.query('DROP TRIGGER IF EXISTS __test_fail_outbox ON cdr_outbox');
      await owner.query('DROP FUNCTION IF EXISTS public.__test_fail_outbox()');
    }
  }, 60_000);

  it('the relay delivers every CDR exactly once to ClickHouse across a crash between the insert and the commit', async () => {
    for (let i = 0; i < 4; i++) {
      source.next(leg({ tenant: fx.A, callId: randomUUID(), sipUser: 'devtest-1001', start: `2026-12-02T1${i}:00:00Z`, answer: `2026-12-02T1${i}:00:01Z`, end: `2026-12-02T1${i}:00:11Z`, billsec: 10, cause: 'NORMAL_CLEARING' }));
    }
    await waitUntil(() => countCdrs(fx.A.id).then((n) => n === 4));

    const { ClickHouseCdrSink } = await import('../../src/modules/outbox/clickhouse.js');
    const { OutboxRelay } = await import('../../src/modules/outbox/outbox-relay.js');
    const { PgCdrOutboxStore } = await import('../../src/modules/calls/cdr-outbox.store.js');
    const { PrismaService } = await import('../../src/database/prisma.service.js');
    const prisma = writerModule.get(PrismaService);
    const realSink = new ClickHouseCdrSink(clickhouse());
    let now = Date.now();
    let crashNext = true;
    const crashingSink = {
      async insert(rows: Parameters<typeof realSink.insert>[0]) {
        await realSink.insert(rows); // ClickHouse accepts the rows ...
        if (crashNext) {
          crashNext = false;
          throw new Error('simulated process death before the Postgres commit'); // ... then we "die"
        }
      },
    };
    const relay = new OutboxRelay({ store: new PgCdrOutboxStore(prisma), sink: crashingSink, clock: () => now });

    const crashed = await relay.runOnce();
    expect(crashed.failed).toBe(1);
    expect(await prisma.withTenant(fx.A.id, (tx) => tx.cdrOutbox.count({ where: { sentAt: null } }))).toBe(4);

    now += 60_000;
    await drain(relay);

    expect(await prisma.withTenant(fx.A.id, (tx) => tx.cdrOutbox.count({ where: { sentAt: null } }))).toBe(0);
    expect(await clickHouseCount(fx.A.id)).toBe(4);
    // Before a merge, the duplicate insert is still on disk; FINAL hides it, and a merge removes it for good.
    await clickhouse().command('OPTIMIZE TABLE azidtalk_analytics.cdrs FINAL');
    const raw = await clickhouse().queryJsonEachRow(
      'SELECT count() AS n FROM azidtalk_analytics.cdrs WHERE tenant_id = {tenant_id:UUID} FORMAT JSONEachRow',
      { tenant_id: fx.A.id },
      (r) => Number((r as { n: string }).n),
    );
    expect(raw[0]).toBe(4);
  }, 90_000);

  it('volume, agents and peak hours match the hand count of the seeded set (day, week, month; zero-filled)', async () => {
    await emitDataset();
    await drain(await buildRelay(() => Date.now()));
    expect(await clickHouseCount(fx.A.id)).toBe(7);
    const sup = await bearer(fx.A.id, fx.A.supervisor.id, 'SUPERVISOR');

    const day = await request(api.getHttpServer()).get('/reports/volume').query({ granularity: 'day', from: '2026-11-30', to: '2026-12-02' }).set('Authorization', sup);
    expect(day.status).toBe(200);
    expect(day.body.buckets).toEqual([
      { bucket: '2026-11-30', calls: 2, answered: 1, unanswered: 1, talkSec: 60 },
      { bucket: '2026-12-01', calls: 2, answered: 1, unanswered: 1, talkSec: 180 },
      { bucket: '2026-12-02', calls: 2, answered: 1, unanswered: 1, talkSec: 30 },
    ]);

    const week = await request(api.getHttpServer()).get('/reports/volume').query({ granularity: 'week', from: '2026-11-30', to: '2026-12-02' }).set('Authorization', sup);
    expect(week.body.buckets).toEqual([{ bucket: '2026-11-30', calls: 6, answered: 3, unanswered: 3, talkSec: 270 }]);

    const month = await request(api.getHttpServer()).get('/reports/volume').query({ granularity: 'month', from: '2026-11-30', to: '2026-12-02' }).set('Authorization', sup);
    expect(month.body.buckets).toEqual([
      { bucket: '2026-11-01', calls: 2, answered: 1, unanswered: 1, talkSec: 60 },
      { bucket: '2026-12-01', calls: 4, answered: 2, unanswered: 2, talkSec: 210 },
    ]);

    const zeroFilled = await request(api.getHttpServer()).get('/reports/volume').query({ granularity: 'day', from: '2026-11-30', to: '2026-12-04' }).set('Authorization', sup);
    const zb = zeroFilled.body as VolumeBody;
    expect(zb.buckets.map((b) => b.bucket)).toEqual(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
    expect(zb.buckets.slice(3)).toEqual([
      { bucket: '2026-12-03', calls: 0, answered: 0, unanswered: 0, talkSec: 0 },
      { bucket: '2026-12-04', calls: 0, answered: 0, unanswered: 0, talkSec: 0 },
    ]);

    const agents = await request(api.getHttpServer()).get('/reports/agents').query({ from: '2026-11-30', to: '2026-12-02' }).set('Authorization', sup);
    expect(agents.body.agents).toEqual([
      { userId: fx.A.agent1.id, legs: 2, answered: 2, talkSec: 240 },
      { userId: fx.A.agent2.id, legs: 3, answered: 1, talkSec: 30 },
    ]);

    const peak = await request(api.getHttpServer()).get('/reports/peak-hours').query({ from: '2026-11-30', to: '2026-12-02' }).set('Authorization', sup);
    const pb = peak.body as PeakBody;
    expect(pb.hours).toHaveLength(24);
    expect(pb.hours.find((h) => h.hour === 9)).toEqual({ hour: 9, calls: 3, answered: 2 });
    expect(pb.hours.find((h) => h.hour === 10)).toEqual({ hour: 10, calls: 1, answered: 0 });
    expect(pb.hours.find((h) => h.hour === 14)).toEqual({ hour: 14, calls: 2, answered: 1 });
    expect(pb.hours.reduce((n, h) => n + h.calls, 0)).toBe(6);
  }, 90_000);

  it('is Supervisor and above: agents get 403, anonymous gets 401, supervisors and admins get 200', async () => {
    const agent = await bearer(fx.A.id, fx.A.agent1.id, 'AGENT');
    const sup = await bearer(fx.A.id, fx.A.supervisor.id, 'SUPERVISOR');
    const admin = await bearer(fx.A.id, fx.A.admin.id, 'ADMIN');
    const q = { granularity: 'day', from: '2026-11-30', to: '2026-12-02' };

    for (const path of ['/reports/volume', '/reports/agents', '/reports/peak-hours']) {
      const params = path === '/reports/volume' ? q : { from: q.from, to: q.to };
      expect((await request(api.getHttpServer()).get(path).query(params).set('Authorization', agent)).status, path).toBe(403);
      expect((await request(api.getHttpServer()).get(path).query(params)).status, path).toBe(401);
      expect((await request(api.getHttpServer()).get(path).query(params).set('Authorization', sup)).status, path).toBe(200);
      expect((await request(api.getHttpServer()).get(path).query(params).set('Authorization', admin)).status, path).toBe(200);
    }
  });

  it('is tenant-scoped: devother sees only devother numbers, and a tenant_id in the query cannot widen the scope', async () => {
    await emitDataset();
    await drain(await buildRelay(() => Date.now()));
    expect(await clickHouseCount(fx.B.id)).toBe(2);
    const supA = await bearer(fx.A.id, fx.A.supervisor.id, 'SUPERVISOR');
    const supB = await bearer(fx.B.id, fx.B.supervisor.id, 'SUPERVISOR');

    const b = await request(api.getHttpServer())
      .get('/reports/volume')
      .query({ granularity: 'day', from: '2026-11-30', to: '2026-12-02' })
      .set('Authorization', supB);
    expect(b.body.buckets).toEqual([
      { bucket: '2026-11-30', calls: 0, answered: 0, unanswered: 0, talkSec: 0 },
      { bucket: '2026-12-01', calls: 2, answered: 1, unanswered: 1, talkSec: 10 },
      { bucket: '2026-12-02', calls: 0, answered: 0, unanswered: 0, talkSec: 0 },
    ]);

    // A tenant_id that is not the caller's is not a query parameter: it is ignored, and A's view stays A's.
    const aWithForeignTenant = await request(api.getHttpServer())
      .get('/reports/volume')
      .query({ granularity: 'week', from: '2026-11-30', to: '2026-12-02', tenant_id: fx.B.id, tenantId: fx.B.id })
      .set('Authorization', supA);
    expect(aWithForeignTenant.body.buckets).toEqual([{ bucket: '2026-11-30', calls: 6, answered: 3, unanswered: 3, talkSec: 270 }]);

    const agentsB = await request(api.getHttpServer()).get('/reports/agents').query({ from: '2026-11-30', to: '2026-12-02' }).set('Authorization', supB);
    expect(agentsB.body.agents).toEqual([{ userId: fx.B.agent1.id, legs: 2, answered: 1, talkSec: 10 }]);
  }, 90_000);

  it('rejects bad parameters with 400 bad_request (granularity, dates, order, range, missing fields)', async () => {
    const sup = await bearer(fx.A.id, fx.A.supervisor.id, 'SUPERVISOR');
    const cases: Array<[string, Record<string, string>]> = [
      ['/reports/volume', { granularity: 'year', from: '2026-11-30', to: '2026-12-02' }],
      ['/reports/volume', { from: '2026-11-30', to: '2026-12-02', granularity: 'DAY' }],
      ['/reports/volume', { granularity: 'day', from: '2026-12-02', to: '2026-11-30' }],
      ['/reports/volume', { granularity: 'day', from: '2026-02-30', to: '2026-12-02' }],
      ['/reports/volume', { granularity: 'day', from: '2025-01-01', to: '2026-12-31' }],
      ['/reports/agents', { from: '2026-11-30' }],
      ['/reports/peak-hours', { from: 'yesterday', to: '2026-12-02' }],
    ];
    for (const [path, query] of cases) {
      const res = await request(api.getHttpServer()).get(path).query(query).set('Authorization', sup);
      expect(res.status, `${path} ${JSON.stringify(query)}`).toBe(400);
      expect(res.body).toEqual({ error: 'bad_request' });
    }
  });

  it('answers 503 unavailable when ClickHouse cannot be reached, and does not echo the credential', async () => {
    const down = await bootApi({ CLICKHOUSE_URL: 'http://127.0.0.1:9', CLICKHOUSE_USER: 'azid', CLICKHOUSE_PASSWORD: 'down-test-secret', OUTBOX_RELAY_ENABLED: 'false' });
    try {
      const sup = await bearer(fx.A.id, fx.A.supervisor.id, 'SUPERVISOR');
      const res = await request(down.getHttpServer()).get('/reports/peak-hours').query({ from: '2026-11-30', to: '2026-12-02' }).set('Authorization', sup);
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'unavailable' });
      expect(JSON.stringify(res.body)).not.toContain('down-test-secret');
    } finally {
      await down.close();
    }
  }, 60_000);
});
