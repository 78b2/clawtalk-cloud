// Spec 21 D19–D22 & §11.2 — ESL bridge + CDR writer integration tests with FakeEslServer + Postgres (I).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { PgProxy } from '../helpers/api-process.js';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { TEST_DATABASE_URL, TEST_FS_ESL_PASSWORD, applyApiTestEnv, describeDb } from '../helpers/env.js';
import { FakeEslServer } from '../helpers/fake-esl.js';

const waitUntil = async (fn: () => Promise<boolean> | boolean, timeoutMs = 8_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs} ms`);
};

describeDb('3 ESL bridge & CDR writer (D19–D22)', () => {
  let owner: PgPool;
  let fx: AuthFixtures;
  let esl1: FakeEslServer;
  let esl2: FakeEslServer;
  let proxy: PgProxy;

  beforeAll(async () => {
    owner = ownerPool();
    const target = new URL(TEST_DATABASE_URL);
    proxy = new PgProxy(target.hostname, Number(target.port || 5432));
    await proxy.up();
  });

  afterAll(async () => {
    await proxy?.down();
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    esl1 = new FakeEslServer();
    esl2 = new FakeEslServer();
    await Promise.all([esl1.start(), esl2.start()]);
  });

  async function bootEslModule(nodes: string, password = TEST_FS_ESL_PASSWORD, dbUrl = TEST_DATABASE_URL) {
    vi.resetModules();
    applyApiTestEnv({ DATABASE_URL: dbUrl, FS_ESL_NODES: nodes, FS_ESL_PASSWORD: password });
    const { AppConfigModule } = await import('../../src/config/config.module.js');
    const { DatabaseModule } = await import('../../src/database/database.module.js');
    const { EslModule } = await import('../../src/modules/telephony/esl/esl.module.js');
    const { CallsModule } = await import('../../src/modules/calls/calls.module.js');
    const { EslBridgeService } = await import('../../src/modules/telephony/esl/esl-bridge.service.js');
    const { CdrWriter } = await import('../../src/modules/calls/cdr-writer.service.js');
    const { PrismaService } = await import('../../src/database/prisma.service.js');

    const moduleRef = await Test.createTestingModule({
      imports: [AppConfigModule, DatabaseModule, EslModule, CallsModule],
    }).compile();
    await moduleRef.init();
    return {
      moduleRef,
      bridge: moduleRef.get(EslBridgeService),
      cdrWriter: moduleRef.get(CdrWriter),
      prisma: moduleRef.get(PrismaService),
    };
  }

  it('connects to two nodes, correlates out-of-order BACKGROUND_JOBs, rejects when disconnected, and enforces api timeout', async () => {
    const ctx = await bootEslModule(`${esl1.address},${esl2.address}`);
    try {
      await Promise.all([esl1.waitForAuthedClients(1), esl2.waitForAuthedClients(1)]);
      expect(ctx.bridge.getStatus()).toBe('up');

      // Events from both nodes arrive on events$
      const seenNodes: string[] = [];
      const sub = ctx.bridge.events$.subscribe((e) => seenNodes.push(e.node));
      const c1 = randomUUID();
      const c2 = randomUUID();
      esl1.sendEvent({
        'Event-Name': 'CHANNEL_CREATE',
        'Event-Date-Timestamp': String(Date.now() * 1000),
        'Unique-ID': c1,
        variable_azid_call_id: c1,
        variable_azid_tenant_slug: 'devtest',
      });
      esl2.sendEvent({
        'Event-Name': 'CHANNEL_CREATE',
        'Event-Date-Timestamp': String(Date.now() * 1000),
        'Unique-ID': c2,
        variable_azid_call_id: c2,
        variable_azid_tenant_slug: 'devother',
      });
      await waitUntil(() => seenNodes.length === 2);
      expect(seenNodes.sort()).toEqual([esl1.address, esl2.address].sort());
      sub.unsubscribe();

      // Out-of-order BACKGROUND_JOB correlation
      const resolvers: Array<{ jobUuid: string; resolve: (r: { result: string }) => void }> = [];
      esl1.setBgapiHandler(
        (_cmd, jobUuid) =>
          new Promise((resolve) => {
            resolvers.push({ jobUuid, resolve });
          }),
      );
      const p1 = ctx.bridge.bgapi(esl1.address, 'status');
      const p2 = ctx.bridge.bgapi(esl1.address, 'uptime');
      await waitUntil(() => resolvers.length === 2);
      // Resolve 2 before 1
      resolvers[1]!.resolve({ result: 'SECOND' });
      resolvers[0]!.resolve({ result: 'FIRST' });
      expect(await p2).toBe('SECOND');
      expect(await p1).toBe('FIRST');
      // D19: correlation is by OUR Job-UUID (sent as a `Job-UUID:` header), never by reply order.
      expect(esl1.bgapiJobUuids).toHaveLength(2);
      expect(esl1.bgapiJobUuids.every((j) => j.fromClient)).toBe(true);
      expect(new Set(esl1.bgapiJobUuids.map((j) => j.jobUuid)).size).toBe(2);
      expect(esl1.bgapiCommands).toEqual(['status', 'uptime']);

      // §6 subscription: exactly these events, JSON format.
      const sub1 = esl1.commandsReceived.find((c) => c.startsWith('event json'));
      expect(sub1, esl1.commandsReceived.join(' | ')).toBeDefined();
      expect(sub1!.split(/\s+/).slice(2).sort()).toEqual(
        ['BACKGROUND_JOB', 'CHANNEL_ANSWER', 'CHANNEL_BRIDGE', 'CHANNEL_CREATE', 'CHANNEL_HANGUP_COMPLETE', 'HEARTBEAT'].sort(),
      );
      // The password is sent only in the `auth` command (and is the configured one).
      expect(esl1.commandsReceived.filter((c) => c.includes(TEST_FS_ESL_PASSWORD))).toEqual([`auth ${TEST_FS_ESL_PASSWORD}`]);

      // Reconnect after disconnect-notice and after abrupt TCP close
      esl1.sendDisconnectNotice();
      await waitUntil(() => esl1.authedClientCount === 1);
      esl1.dropAllConnections();
      await waitUntil(() => esl1.authedClientCount === 1);

      // Command while disconnected rejects immediately
      await expect(ctx.bridge.api('127.0.0.1:9', 'status')).rejects.toThrow();

      // api timeout
      esl1.setApiHandler(() => new Promise(() => undefined));
      await expect(ctx.bridge.api(esl1.address, 'status', 200)).rejects.toThrow(/timeout/i);
    } finally {
      await ctx.moduleRef.close();
      await Promise.all([esl1.stop(), esl2.stop()]);
    }
  });

  it('wrong ESL password backs off, logs ERROR, and NEVER logs the password', async () => {
    const errors: string[] = [];
    const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation((msg: unknown) => {
      errors.push(String(msg));
    });
    const secretPw = 'super-secret-wrong-esl-password-0123456789';
    const ctx = await bootEslModule(esl1.address, secretPw);
    try {
      await waitUntil(() => errors.length > 0);
      expect(errors.join('\n')).not.toContain(secretPw);
      expect(ctx.bridge.getStatus()).toBe('down');
    } finally {
      spy.mockRestore();
      await ctx.moduleRef.close();
      await Promise.all([esl1.stop(), esl2.stop()]);
    }
  });

  it('enforces ESL tenant anti-spoofing, writes idempotent per-leg CDRs with resolved user_id, and survives Postgres outage (3 bounded retries)', async () => {
    const ctx = await bootEslModule(esl1.address, TEST_FS_ESL_PASSWORD, proxy.wrap(TEST_DATABASE_URL));
    try {
      await esl1.waitForAuthedClients(1);

      const nowUs = String(Date.now() * 1000);
      const endUs = String(Date.now() * 1000 + 5_000_000);
      const callA = randomUUID();
      const legB = randomUUID();

      // 1. Spoofing test: azid_tenant_slug=devtest + sip_h_X-AZ-Tenant=devother -> devtest only
      esl1.sendEvent({
        'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
        'Event-Date-Timestamp': endUs,
        'Unique-ID': callA,
        variable_azid_call_id: callA,
        variable_azid_tenant_slug: 'devtest',
        'variable_sip_h_X-AZ-Tenant': 'devother',
        variable_azid_sip_user: 'devtest-1001',
        'Caller-Caller-ID-Number': 'devtest-1001',
        'Caller-Destination-Number': '1002',
        'Caller-Channel-Created-Time': nowUs,
        'Caller-Channel-Answered-Time': nowUs,
        'Caller-Channel-Hangup-Time': endUs,
        'Hangup-Cause': 'NORMAL_CLEARING',
        variable_billsec: '5',
      });

      // Duplicate event for callA -> must remain one row (leg_uuid UNIQUE)
      esl1.sendEvent({
        'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
        'Event-Date-Timestamp': endUs,
        'Unique-ID': callA,
        variable_azid_call_id: callA,
        variable_azid_tenant_slug: 'devtest',
        variable_azid_sip_user: 'devtest-1001',
        'Caller-Caller-ID-Number': 'devtest-1001',
        'Caller-Destination-Number': '1002',
        'Caller-Channel-Created-Time': nowUs,
        'Caller-Channel-Answered-Time': nowUs,
        'Caller-Channel-Hangup-Time': endUs,
        'Hangup-Cause': 'NORMAL_CLEARING',
        variable_billsec: '5',
      });

      // 2. B-leg with spoofed cross-tenant sip_user -> sip_user & user_id nulled
      esl1.sendEvent({
        'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
        'Event-Date-Timestamp': endUs,
        'Unique-ID': legB,
        variable_azid_call_id: callA,
        variable_azid_tenant_slug: 'devtest',
        variable_azid_sip_user: 'devother-1001',
        'Caller-Caller-ID-Number': 'devtest-1001',
        'Caller-Destination-Number': '1002',
        'Caller-Channel-Created-Time': nowUs,
        'Caller-Channel-Answered-Time': '0',
        'Caller-Channel-Hangup-Time': endUs,
        'Hangup-Cause': 'USER_BUSY',
        variable_billsec: '0',
      });

      // 3. Only sip_h_X-AZ-Tenant (no azid_tenant_slug) -> dropped & counted; unknown slug -> dropped
      esl1.sendEvent({
        'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
        'Event-Date-Timestamp': endUs,
        'Unique-ID': randomUUID(),
        variable_azid_call_id: randomUUID(),
        'variable_sip_h_X-AZ-Tenant': 'devother',
        'Caller-Channel-Created-Time': nowUs,
        'Caller-Channel-Answered-Time': '0',
        'Caller-Channel-Hangup-Time': endUs,
        'Hangup-Cause': 'CALL_REJECTED',
        variable_billsec: '0',
      });
      esl1.sendEvent({
        'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
        'Event-Date-Timestamp': endUs,
        'Unique-ID': randomUUID(),
        variable_azid_call_id: randomUUID(),
        variable_azid_tenant_slug: 'nosuchtenant',
        'Caller-Channel-Created-Time': nowUs,
        'Caller-Channel-Answered-Time': '0',
        'Caller-Channel-Hangup-Time': endUs,
        'Hangup-Cause': 'CALL_REJECTED',
        variable_billsec: '0',
      });

      await waitUntil(async () => {
        const rows = await ctx.prisma.withTenant(fx.A.id, (tx) => tx.cdr.findMany());
        return rows.length === 2;
      });

      const aRows = await ctx.prisma.withTenant(fx.A.id, (tx) => tx.cdr.findMany({ orderBy: { leg: 'asc' } }));
      expect(aRows).toHaveLength(2);
      expect(aRows[0]).toMatchObject({
        leg: 'A',
        callId: callA,
        legUuid: callA,
        sipUser: 'devtest-1001',
        userId: fx.A.agent1.id,
        disposition: 'ANSWERED',
        billsec: 5,
      });
      expect(aRows[1]).toMatchObject({
        leg: 'B',
        callId: callA,
        legUuid: legB,
        sipUser: null,
        userId: null,
        disposition: 'BUSY',
        billsec: 0,
      });
      const bRows = await ctx.prisma.withTenant(fx.B.id, (tx) => tx.cdr.findMany());
      expect(bRows).toEqual([]);
      expect(ctx.bridge.stats.droppedMissingSlug).toBeGreaterThanOrEqual(1);
      expect(ctx.bridge.stats.droppedUnknownSlug).toBeGreaterThanOrEqual(1);

      // 4. Postgres down -> 3 bounded retries, dropped and counted, loop survives for subsequent calls
      await proxy.down();
      const droppedLeg = randomUUID();
      esl1.sendEvent({
        'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
        'Event-Date-Timestamp': endUs,
        'Unique-ID': droppedLeg,
        variable_azid_call_id: droppedLeg,
        variable_azid_tenant_slug: 'devtest',
        'Caller-Channel-Created-Time': nowUs,
        'Caller-Channel-Answered-Time': '0',
        'Caller-Channel-Hangup-Time': endUs,
        'Hangup-Cause': 'NO_ANSWER',
        variable_billsec: '0',
      });
      await waitUntil(() => ctx.cdrWriter.stats.droppedDbError >= 1, 12_000);

      await proxy.up();
      const recoveredLeg = randomUUID();
      esl1.sendEvent({
        'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
        'Event-Date-Timestamp': endUs,
        'Unique-ID': recoveredLeg,
        variable_azid_call_id: recoveredLeg,
        variable_azid_tenant_slug: 'devtest',
        'Caller-Channel-Created-Time': nowUs,
        'Caller-Channel-Answered-Time': '0',
        'Caller-Channel-Hangup-Time': endUs,
        'Hangup-Cause': 'ORIGINATOR_CANCEL',
        variable_billsec: '0',
      });
      await waitUntil(async () => {
        const rows = await ctx.prisma.withTenant(fx.A.id, (tx) => tx.cdr.findMany({ where: { legUuid: recoveredLeg } }));
        return rows.length === 1;
      }, 10_000);
    } finally {
      await ctx.moduleRef.close();
      await Promise.all([esl1.stop(), esl2.stop()]);
    }
  });
});
