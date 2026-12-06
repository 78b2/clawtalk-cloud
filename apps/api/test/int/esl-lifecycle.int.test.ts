// Spec 21 D19–D21 & §11.2 — ESL leg lifecycle and command framing, end to end through the real EslBridgeService
// against FakeEslServer (wire protocol) + Postgres (tenant_id_by_slug) (I).
//
// - An inbound A-leg's CHANNEL_CREATE carries no slug (the dialplan exports it later), so its `call.started` comes
//   from its FIRST slug-bearing event, with `at` = `Caller-Channel-Created-Time`, and the leg's events arrive as
//   started -> answered -> hungup.
// - Duplicates per (leg, type) and anything after a leg's hangup are dropped.
// - `bgapi`/`api` refuse a command containing CR or LF (it would end the ESL frame and inject a second command).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { Subscription } from 'rxjs';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { CallEvent } from '../../src/common/contracts/call-events.js';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { TEST_FS_ESL_PASSWORD, applyApiTestEnv, describeDb } from '../helpers/env.js';
import { FakeEslServer } from '../helpers/fake-esl.js';

const waitUntil = async (fn: () => boolean, timeoutMs = 8_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs} ms`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const us = (ms: number) => String(ms * 1000);

describeDb('3 ESL leg lifecycle & command framing (D19–D21, fake ESL server)', () => {
  let owner: PgPool;
  let fx: AuthFixtures;
  let esl: FakeEslServer;
  let ctx: Awaited<ReturnType<typeof boot>>;
  let events: CallEvent[];
  let sub: Subscription;

  async function boot() {
    vi.resetModules();
    applyApiTestEnv({ FS_ESL_NODES: esl.address, FS_ESL_PASSWORD: TEST_FS_ESL_PASSWORD });
    const { AppConfigModule } = await import('../../src/config/config.module.js');
    const { DatabaseModule } = await import('../../src/database/database.module.js');
    const { EslModule } = await import('../../src/modules/telephony/esl/esl.module.js');
    const { EslBridgeService } = await import('../../src/modules/telephony/esl/esl-bridge.service.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppConfigModule, DatabaseModule, EslModule] }).compile();
    await moduleRef.init();
    return { moduleRef, bridge: moduleRef.get(EslBridgeService) };
  }

  beforeAll(() => {
    owner = ownerPool();
  });

  afterAll(async () => {
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    esl = new FakeEslServer();
    await esl.start();
    ctx = await boot();
    await esl.waitForAuthedClients(1);
    // Authed is not enough: events only flow once the `event json` subscription was acknowledged.
    await waitUntil(() => ctx.bridge.getStatus() === 'up');
    events = [];
    sub = ctx.bridge.events$.subscribe((e) => events.push(e));
  });

  afterEach(async () => {
    sub?.unsubscribe();
    await ctx?.moduleRef.close();
    await esl?.stop();
  });

  const forLeg = (legId: string) => events.filter((e) => e.legId === legId);
  const types = (legId: string) => forLeg(legId).map((e) => e.type);

  /** A channel event as FreeSWITCH sends it; `slug: null` = before the dialplan exported `azid_tenant_slug`. */
  function channelEvent(
    name: 'CHANNEL_CREATE' | 'CHANNEL_ANSWER' | 'CHANNEL_BRIDGE' | 'CHANNEL_HANGUP_COMPLETE',
    o: { legId: string; callId: string; slug: string | null; createdMs: number; atMs: number; sipUser?: string; answeredMs?: number },
  ): Record<string, string> {
    const ev: Record<string, string> = {
      'Event-Name': name,
      'Event-Date-Timestamp': us(o.atMs),
      'Unique-ID': o.legId,
      'Caller-Caller-ID-Number': o.sipUser ?? 'devtest-1001',
      'Caller-Destination-Number': '1002',
      'Caller-Channel-Created-Time': us(o.createdMs),
    };
    if (o.slug !== null) {
      ev.variable_azid_tenant_slug = o.slug;
      ev.variable_azid_call_id = o.callId;
      if (o.sipUser) ev.variable_azid_sip_user = o.sipUser;
    }
    if (name === 'CHANNEL_HANGUP_COMPLETE') {
      ev['Caller-Channel-Answered-Time'] = o.answeredMs !== undefined ? us(o.answeredMs) : '0';
      ev['Caller-Channel-Hangup-Time'] = us(o.atMs);
      ev['Hangup-Cause'] = 'NORMAL_CLEARING';
      ev.variable_billsec = o.answeredMs !== undefined ? String(Math.floor((o.atMs - o.answeredMs) / 1000)) : '0';
    }
    return ev;
  }

  it('inbound A-leg: `call.started` comes from the first slug-bearing event, `at` = channel creation time, order started -> answered -> hungup', async () => {
    const legA = randomUUID(); // inbound A-leg: azid_call_id == Unique-ID once exported
    const missed = randomUUID(); // a second inbound A-leg that is never answered (first slug event = hangup)
    const t0 = Date.now() - 20_000;
    const a = { legId: legA, callId: legA, sipUser: 'devtest-1001', createdMs: t0 };
    const m = { legId: missed, callId: missed, sipUser: 'devtest-1002', createdMs: t0 + 1_000 };
    const missingBefore = ctx.bridge.stats.droppedMissingSlug;

    // CHANNEL_CREATE fires before the dialplan exports the slug: dropped (counted), no call.started yet.
    esl.sendEvent(channelEvent('CHANNEL_CREATE', { ...a, slug: null, atMs: t0 }));
    esl.sendEvent(channelEvent('CHANNEL_CREATE', { ...m, slug: null, atMs: t0 + 1_000 }));
    await waitUntil(() => ctx.bridge.stats.droppedMissingSlug >= missingBefore + 2);
    await sleep(150);
    expect(events, 'nothing is published for a slug-less CHANNEL_CREATE').toEqual([]);

    // Then the slug-bearing events, back to back (the first one also triggers the async slug lookup).
    esl.sendEvent(channelEvent('CHANNEL_ANSWER', { ...a, slug: 'devtest', atMs: t0 + 4_000 }));
    esl.sendEvent(channelEvent('CHANNEL_HANGUP_COMPLETE', { ...m, slug: 'devtest', atMs: t0 + 9_000 }));
    esl.sendEvent(channelEvent('CHANNEL_HANGUP_COMPLETE', { ...a, slug: 'devtest', atMs: t0 + 12_000, answeredMs: t0 + 4_000 }));

    await waitUntil(() => forLeg(legA).length >= 3 && forLeg(missed).length >= 2);
    await sleep(200);

    expect(types(legA)).toEqual(['call.started', 'call.answered', 'call.hungup']);
    const [started, answered, hungup] = forLeg(legA);
    expect(started).toMatchObject({ tenantId: fx.A.id, callId: legA, legId: legA, leg: 'A', sipUser: 'devtest-1001', node: esl.address });
    expect(started!.at.getTime(), '`at` of the synthesized call.started = Caller-Channel-Created-Time').toBe(t0);
    // Control: it is not the time of the event that triggered it.
    expect(answered!.at.getTime()).toBe(t0 + 4_000);
    expect(hungup).toMatchObject({ type: 'call.hungup', tenantId: fx.A.id, billsec: 8 });

    // The never-answered leg: started (at its creation) -> hungup, no answered.
    expect(types(missed)).toEqual(['call.started', 'call.hungup']);
    expect(forLeg(missed)[0]!.at.getTime()).toBe(t0 + 1_000);
    expect(forLeg(missed)[0]).toMatchObject({ tenantId: fx.A.id, sipUser: 'devtest-1002', leg: 'A' });

    // Exactly one call.started per leg, nothing for any other tenant.
    expect(events.filter((e) => e.type === 'call.started')).toHaveLength(2);
    expect(events.every((e) => e.tenantId === fx.A.id)).toBe(true);
  });

  it('drops duplicates per (leg, type) and every event after the leg hung up', async () => {
    const callId = randomUUID();
    const legB = randomUUID(); // B-leg: carries the exported slug from CHANNEL_CREATE on
    const other = randomUUID(); // a second leg of another tenant: same event types are NOT duplicates of legB's
    const t0 = Date.now() - 30_000;
    const b = { legId: legB, callId, slug: 'devtest', sipUser: 'devtest-1002', createdMs: t0 };
    const o = { legId: other, callId: other, slug: 'devother', sipUser: 'devother-1001', createdMs: t0 };

    const sequence: Array<Record<string, string>> = [
      channelEvent('CHANNEL_CREATE', { ...b, atMs: t0 }),
      channelEvent('CHANNEL_CREATE', { ...b, atMs: t0 }), // duplicate (e.g. replay after an ESL reconnect)
      channelEvent('CHANNEL_CREATE', { ...o, atMs: t0 }),
      channelEvent('CHANNEL_ANSWER', { ...b, atMs: t0 + 2_000 }),
      channelEvent('CHANNEL_ANSWER', { ...b, atMs: t0 + 2_500 }), // duplicate type, different timestamp
      channelEvent('CHANNEL_ANSWER', { ...o, atMs: t0 + 2_000 }),
      channelEvent('CHANNEL_BRIDGE', { ...b, atMs: t0 + 2_100 }),
      channelEvent('CHANNEL_HANGUP_COMPLETE', { ...b, atMs: t0 + 9_000, answeredMs: t0 + 2_000 }),
      // After hangup: replayed hangup, a late answer, a late bridge, even a late create are all dropped.
      channelEvent('CHANNEL_HANGUP_COMPLETE', { ...b, atMs: t0 + 9_000, answeredMs: t0 + 2_000 }),
      channelEvent('CHANNEL_ANSWER', { ...b, atMs: t0 + 9_500 }),
      channelEvent('CHANNEL_BRIDGE', { ...b, atMs: t0 + 9_600 }),
      channelEvent('CHANNEL_CREATE', { ...b, atMs: t0 + 9_700 }),
      channelEvent('CHANNEL_HANGUP_COMPLETE', { ...o, atMs: t0 + 10_000, answeredMs: t0 + 2_000 }),
      channelEvent('CHANNEL_HANGUP_COMPLETE', { ...o, atMs: t0 + 10_000, answeredMs: t0 + 2_000 }),
    ];
    for (const ev of sequence) esl.sendEvent(ev);

    await waitUntil(() => forLeg(legB).length >= 4 && forLeg(other).length >= 3);
    await sleep(300); // anything still in flight would land now

    expect(types(legB)).toEqual(['call.started', 'call.answered', 'call.bridged', 'call.hungup']);
    expect(forLeg(legB)[0]!.at.getTime(), 'a real CHANNEL_CREATE is used as call.started').toBe(t0);
    expect(forLeg(legB)[1]!.at.getTime(), 'the first CHANNEL_ANSWER wins').toBe(t0 + 2_000);
    expect(forLeg(legB).every((e) => e.tenantId === fx.A.id && e.leg === 'B' && e.callId === callId)).toBe(true);

    expect(types(other)).toEqual(['call.started', 'call.answered', 'call.hungup']);
    expect(forLeg(other).every((e) => e.tenantId === fx.B.id)).toBe(true);
    expect(events).toHaveLength(7);
  });

  it('`bgapi` (and `api`) with CR or LF in the command is refused before anything is written; a one-line command works', async () => {
    const node = esl.address;
    const injected = [
      'status\nbgapi originate sofia/internal/x@evil &park',
      'status\r\nbgapi originate sofia/internal/x@evil &park',
      'status\rbgapi originate sofia/internal/x@evil &park',
      'status\n',
      '\nstatus',
      '',
    ];
    const before = esl.commandsReceived.length;
    for (const cmd of injected) {
      await expect(ctx.bridge.bgapi(node, cmd), JSON.stringify(cmd)).rejects.toThrow(TypeError);
      await expect(ctx.bridge.api(node, cmd), JSON.stringify(cmd)).rejects.toThrow(TypeError);
    }
    await sleep(200);
    expect(esl.bgapiCommands, 'no bgapi reached the server').toEqual([]);
    expect(esl.commandsReceived.slice(before), 'nothing at all was written').toEqual([]);
    expect(esl.commandsReceived.some((c) => c.includes('originate'))).toBe(false);

    // The connection is still healthy (a refused command did not desync or drop it): positive control.
    expect(ctx.bridge.getStatus()).toBe('up');
    esl.setBgapiHandler(() => ({ result: '+OK UP 0 years' }));
    await expect(ctx.bridge.bgapi(node, 'status')).resolves.toBe('+OK UP 0 years');
    expect(esl.bgapiCommands).toEqual(['status']);
    esl.setApiHandler((c) => `+OK ${c}`);
    await expect(ctx.bridge.api(node, 'uptime')).resolves.toBe('+OK uptime');
  });
});
