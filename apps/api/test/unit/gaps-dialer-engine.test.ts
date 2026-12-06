// QA gap tests for the power dialer (Sprint 8 tasks 8.3 to 8.5, vault 29). These cover rules the existing
// dialer-engine.test.ts does not reach: duplicate and stale hangups, the 2 h watchdog, lease renewal during a live call,
// a refused originate, a halt that races a pop, a pause during a call, and the pause clamp.
// Same harness as dialer-engine.test.ts: fake timers, the in-memory queue twin, and the REAL EslCommands over a fake
// transport, so every command the engine sends is validated.
import { randomUUID } from 'node:crypto';
import { EMPTY, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { CallEventSource, type CallEvent } from '../../src/common/contracts/index.js';
import { DialerService, clampPauseMs, DIALER_LEASE_MS } from '../../src/modules/dialer/dialer.service.js';
import type { DialerAgent, DialerCampaign, DialerContact } from '../../src/modules/dialer/dialer-ports.js';
import type { DialerQueuePort, DialerSessionFields } from '../../src/modules/dialer/dialer-queue.js';
import { parseTenantId, type TenantId } from '../../src/database/tenant-id.js';
import { EslCommands } from '../../src/modules/telephony/esl/esl-commands.js';
import type { PresenceService } from '../../src/modules/presence/presence.service.js';
import { SpendCapReachedError } from '../../src/modules/billing/spend-cap.js';
import type { OutboundPolicy } from '../../src/modules/dialer/dialer-ports.js';

const OWNED_DID = '+15550199';

const NODE = '127.0.0.1:8021';
const TONE = 'tone_stream://%(400,200,440)';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

class MemoryQueue implements DialerQueuePort {
  state = new Map<string, string>();
  queue = new Map<string, Map<string, number>>();
  inflight = new Map<string, Map<string, number>>();
  sessions = new Map<string, DialerSessionFields>();
  private k(t: TenantId, c: string): string {
    return `${t}:${c}`;
  }
  private q(t: TenantId, c: string): Map<string, number> {
    if (!this.queue.has(this.k(t, c))) this.queue.set(this.k(t, c), new Map());
    return this.queue.get(this.k(t, c))!;
  }
  private f(t: TenantId, c: string): Map<string, number> {
    if (!this.inflight.has(this.k(t, c))) this.inflight.set(this.k(t, c), new Map());
    return this.inflight.get(this.k(t, c))!;
  }
  async enqueue(t: TenantId, c: string, entries: ReadonlyArray<{ contactId: string; dueAtMs: number }>): Promise<number> {
    let added = 0;
    for (const e of entries) {
      if (!this.q(t, c).has(e.contactId)) {
        this.q(t, c).set(e.contactId, e.dueAtMs);
        added++;
      }
    }
    return added;
  }
  async popDue(t: TenantId, c: string, nowMs: number, leaseMs: number): Promise<string | null> {
    if ((this.state.get(this.k(t, c)) ?? 'IDLE') !== 'RUNNING') return null;
    const due = [...this.q(t, c)].filter(([, s]) => s <= nowMs).sort((a, b) => a[1] - b[1])[0];
    if (!due) return null;
    this.q(t, c).delete(due[0]);
    this.f(t, c).set(due[0], nowMs + leaseMs);
    return due[0];
  }
  async schedule(t: TenantId, c: string, contactId: string, dueAtMs: number): Promise<void> {
    this.f(t, c).delete(contactId);
    this.q(t, c).set(contactId, dueAtMs);
  }
  async complete(t: TenantId, c: string, contactId: string): Promise<void> {
    this.f(t, c).delete(contactId);
  }
  async renewLease(t: TenantId, c: string, contactId: string, nowMs: number, leaseMs: number): Promise<void> {
    if (this.f(t, c).has(contactId)) this.f(t, c).set(contactId, nowMs + leaseMs);
  }
  async reapExpired(t: TenantId, c: string, nowMs: number): Promise<number> {
    let n = 0;
    for (const [id, until] of [...this.f(t, c)]) {
      if (until <= nowMs) {
        this.f(t, c).delete(id);
        this.q(t, c).set(id, nowMs);
        n++;
      }
    }
    return n;
  }
  async getState(t: TenantId, c: string) {
    return (this.state.get(this.k(t, c)) ?? 'IDLE') as 'IDLE';
  }
  async setState(t: TenantId, c: string, state: 'RUNNING' | 'PAUSED' | 'STOPPED'): Promise<void> {
    this.state.set(this.k(t, c), state);
  }
  async counts(t: TenantId, c: string) {
    return { queued: this.q(t, c).size, inFlight: this.f(t, c).size };
  }
  async registerCampaign(): Promise<void> {}
  async listCampaigns() {
    return [];
  }
  async setSession(t: TenantId, c: string, agent: string, s: DialerSessionFields): Promise<void> {
    this.sessions.set(`${this.k(t, c)}:${agent}`, s);
  }
  async getSession(t: TenantId, c: string, agent: string): Promise<DialerSessionFields | null> {
    return this.sessions.get(`${this.k(t, c)}:${agent}`) ?? null;
  }
  async clearSession(t: TenantId, c: string, agent: string): Promise<void> {
    this.sessions.delete(`${this.k(t, c)}:${agent}`);
  }
}

function hangupA(callId: string, tenantId: TenantId): CallEvent {
  return {
    type: 'call.hungup',
    tenantId,
    callId,
    legId: callId,
    leg: 'A',
    sipUser: 'devtest-1001',
    caller: null,
    destination: '9001',
    node: NODE,
    at: new Date(),
    cause: 'NORMAL_CLEARING',
    startedAt: new Date(),
    answeredAt: null,
    endedAt: new Date(),
    billsec: 0,
  };
}

class FakeEvents extends CallEventSource {
  readonly subject = new Subject<CallEvent>();
  override readonly events$ = this.subject.asObservable();
  override readonly liveLegs$ = EMPTY;
}

describe('gap: dialer lease, watchdog, refusal and halt rules (vault 29)', () => {
  let tenant: TenantId;
  let campaignId: string;
  let agentId: string;
  let campaign: { -readonly [K in keyof DialerCampaign]: DialerCampaign[K] };
  let contacts: Map<string, DialerContact>;
  let queue: MemoryQueue;
  let api: Mock<(node: string, command: string) => Promise<string>>;
  let bgapi: Mock<(node: string, command: string) => Promise<string>>;
  let commands: EslCommands;
  let events: FakeEvents;
  let engine: DialerService;
  let capReached: boolean;
  let assertOutbound: Mock<() => Promise<void>>;
  let outbound: OutboundPolicy | undefined;
  let resolveOwnedDid: Mock<(tenantId: TenantId, didId: string) => Promise<string | null>>;

  const agent = (): DialerAgent => ({ userId: agentId, tenantSlug: 'devtest', sipUser: 'devtest-1001', extension: '1001' });

  function addContact(id: string, phoneNumber: string): void {
    contacts.set(id, { id, phoneNumber, fullName: `Lead ${id}`, customFields: {} });
    void queue.enqueue(tenant, campaignId, [{ contactId: id, dueAtMs: Date.now() - 1 }]);
  }

  /** The callId of the n-th originate (the engine generates it; it is the A-leg Unique-ID). */
  function callIdOf(n: number): string {
    const cmd = String(bgapi.mock.calls[n]?.[1] ?? '');
    const m = /origination_uuid=([0-9a-f-]{36})/.exec(cmd);
    if (!m) throw new Error(`no originate #${n}: ${cmd}`);
    return m[1]!;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    tenant = parseTenantId(randomUUID());
    campaignId = randomUUID();
    agentId = randomUUID();
    campaign = {
      id: campaignId,
      name: 'Q4 outreach',
      status: 'RUNNING',
      ringGroupId: randomUUID(),
      pauseSeconds: 3,
      voicemailAudio: TONE,
      callerDidId: randomUUID(),
    };
    contacts = new Map();
    queue = new MemoryQueue();
    api = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK');
    bgapi = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK Job-UUID: 1');
    commands = new EslCommands({ api, bgapi });
    events = new FakeEvents();
    const dnc = { isSuppressed: vi.fn(async () => false) };
    const player = { play: vi.fn(async () => undefined) };
    const presence = { orderRingGroupCandidates: vi.fn(async (_t: TenantId, _g: string, _s: string, members: unknown[]) => members) };
    const directory = {
      findCampaign: vi.fn(async (_t: TenantId, id: string) => (id === campaignId ? campaign : null)),
      findContact: vi.fn(async (_t: TenantId, id: string) => contacts.get(id) ?? null),
    };
    const roster = {
      resolveAgent: vi.fn(async (_t: TenantId, _g: string, userId: string) => (userId === agentId ? agent() : null)),
    };
    capReached = false;
    assertOutbound = vi.fn(async () => {
      if (capReached) throw new SpendCapReachedError();
    });
    outbound = { assertCanPlaceOutbound: assertOutbound };
    resolveOwnedDid = vi.fn(async () => OWNED_DID);
    engine = new DialerService(
      queue,
      directory,
      dnc,
      player,
      roster,
      presence as unknown as PresenceService,
      commands,
      events,
      [NODE],
      outbound,
      { resolveOwnedDid },
    );
    engine.onModuleInit();
  });

  afterEach(() => {
    engine.onModuleDestroy();
    vi.useRealTimers();
  });

  it('a duplicate hangup for the same call starts no second dial: one call per pause, and a call still up blocks the next', async () => {
    addContact('lead-1', '9001');
    addContact('lead-2', '9003');
    addContact('lead-3', '9005');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const callId = callIdOf(0);

    events.subject.next(hangupA(callId, tenant));
    events.subject.next(hangupA(callId, tenant));
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(2);

    // The second call is up and has no hangup yet: nothing else may be dialed on top of it.
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(2);
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 1 });
  });

  it('a late hangup for an earlier call does not end the call that is up now', async () => {
    addContact('lead-1', '9001');
    addContact('lead-2', '9003');
    addContact('lead-3', '9005');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const first = callIdOf(0);
    events.subject.next(hangupA(first, tenant));
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(2);

    events.subject.next(hangupA(first, tenant));
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(2);
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 1 });
  });

  it('the 2 h watchdog ends a call with no hangup: the chain resumes after the pause, and the timed-out contact is not released early', async () => {
    addContact('lead-1', '9001');
    addContact('lead-2', '9003');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(1);

    // No hangup arrives. The watchdog fires at 2 h after the originate.
    await vi.advanceTimersByTimeAsync(2 * HOUR - 1);
    expect(bgapi).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1 + 3 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(2);
    expect(String(bgapi.mock.calls[1]![1])).toContain(' 9003 XML azidtalk_routing');

    // The timed-out contact is not completed and not requeued: it stays leased, so nothing dials it again yet.
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 0, inFlight: 2 });
    expect(await queue.reapExpired(tenant, campaignId, Date.now())).toBe(0);

    // Once its lease runs out it is reclaimed to the queue (the reaper's job). The live second call keeps its own lease.
    await vi.advanceTimersByTimeAsync(21 * MINUTE);
    expect(await queue.reapExpired(tenant, campaignId, Date.now())).toBe(1);
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 1 });
    expect(DIALER_LEASE_MS).toBe(30 * MINUTE);
  });

  it('a live call keeps its lease: the 10-minute renewal stops the reaper reclaiming a contact still on a call after 30 minutes', async () => {
    addContact('lead-1', '9001');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const callId = callIdOf(0);

    await vi.advanceTimersByTimeAsync(35 * MINUTE);
    expect(bgapi).toHaveBeenCalledTimes(1);
    expect(await queue.reapExpired(tenant, campaignId, Date.now())).toBe(0);
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 0, inFlight: 1 });

    events.subject.next(hangupA(callId, tenant));
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 0, inFlight: 0 });
  });

  it('spend cap (vault 31): a PSTN lead refused by the cap is requeued with a 60 s backoff, sends nothing, and is dialed once the cap allows', async () => {
    addContact('lead-pstn', '+15550100');
    capReached = true;
    const pstn = vi.spyOn(commands, 'originateToNumber');
    const policy = assertOutbound;
    await engine.start(tenant, campaignId, agentId);

    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(pstn).not.toHaveBeenCalled();
    expect(bgapi).not.toHaveBeenCalled();
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });

    await vi.advanceTimersByTimeAsync(60 * SECOND - 1);
    expect(policy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(policy).toHaveBeenCalledTimes(2);
    expect(bgapi).not.toHaveBeenCalled();

    // The cap is lifted (a payment brought the owed amount down): the same lead is dialed through the gateway,
    // with the campaign's owned DID as the caller ID.
    capReached = false;
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(pstn).toHaveBeenCalledTimes(1);
    expect(bgapi).toHaveBeenCalledTimes(1);
    const cmd = String(bgapi.mock.calls[0]![1]);
    expect(cmd).toContain('sofia/gateway/telnyx/+15550100');
    expect(cmd).toContain(`origination_caller_id_number=${OWNED_DID}`);
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 0, inFlight: 1 });
  });

  it('spend cap (vault 31): an internal extension call is not a PSTN outbound, so the cap does not refuse it', async () => {
    addContact('lead-internal', '9001');
    capReached = true;
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(1);
    expect(String(bgapi.mock.calls[0]![1])).toContain(' 9001 XML azidtalk_routing');
    expect(assertOutbound).not.toHaveBeenCalled();
  });

  it('PSTN fail closed: a lead with no caller ID, or a caller ID the tenant does not own, is refused before the cap is consulted and nothing is sent', async () => {
    addContact('lead-pstn', '+15550100');
    const pstn = vi.spyOn(commands, 'originateToNumber');
    const policy = assertOutbound;

    campaign.callerDidId = null;
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(policy).not.toHaveBeenCalled();
    expect(pstn).not.toHaveBeenCalled();
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });

    // A DID that is removed (or belongs to another tenant) after the campaign started is refused at the next dial.
    campaign.callerDidId = randomUUID();
    resolveOwnedDid.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(policy).not.toHaveBeenCalled();
    expect(pstn).not.toHaveBeenCalled();
    expect(bgapi).not.toHaveBeenCalled();
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });
  });

  it('PSTN fail closed: with no outbound policy bound, no PSTN call is placed', async () => {
    addContact('lead-pstn', '+15550100');
    const pstn = vi.spyOn(commands, 'originateToNumber');
    engine.onModuleDestroy();
    engine = new DialerService(
      queue,
      { findCampaign: async () => campaign, findContact: async (_t: TenantId, id: string) => contacts.get(id) ?? null },
      { isSuppressed: async () => false },
      { play: async () => undefined },
      { resolveAgent: async () => agent() },
      { orderRingGroupCandidates: async (_t: TenantId, _g: string, _s: string, members: unknown[]) => members } as unknown as PresenceService,
      commands,
      events,
      [NODE],
      undefined,
      { resolveOwnedDid },
    );
    engine.onModuleInit();
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(pstn).not.toHaveBeenCalled();
    expect(bgapi).not.toHaveBeenCalled();
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });
  });

  it('a campaign whose ring group is removed while it runs dials nothing more', async () => {
    addContact('lead-1', '9001');
    addContact('lead-2', '9003');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const callId = callIdOf(0);

    campaign.ringGroupId = null;
    events.subject.next(hangupA(callId, tenant));
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(1);
  });

  it('a stop that lands while a pop is in flight hands the contact back: a stopped campaign keeps its whole queue', async () => {
    addContact('lead-1', '9001');
    const realPop = queue.popDue.bind(queue);
    vi.spyOn(queue, 'popDue').mockImplementationOnce(async (t, c, now, lease) => {
      const id = await realPop(t, c, now, lease);
      await engine.stop(tenant, campaignId, agentId);
      return id;
    });
    await engine.start(tenant, campaignId, agentId);

    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(bgapi).not.toHaveBeenCalled();
    expect(await queue.getState(tenant, campaignId)).toBe('STOPPED');
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });
  });

  it('a pause that lands during a call: when that call ends, nothing follows it', async () => {
    addContact('lead-1', '9001');
    addContact('lead-2', '9003');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const callId = callIdOf(0);

    await engine.pause(tenant, campaignId, agentId);
    events.subject.next(hangupA(callId, tenant));
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(1);
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });
  });

  it('a pause that is not a finite number falls back to the 3 s minimum, and the 30 s cap holds', () => {
    expect(clampPauseMs(Number.NaN)).toBe(3 * SECOND);
    expect(clampPauseMs(Number.POSITIVE_INFINITY)).toBe(3 * SECOND);
    expect(clampPauseMs(-5)).toBe(3 * SECOND);
    expect(clampPauseMs(30)).toBe(30 * SECOND);
    expect(clampPauseMs(31)).toBe(30 * SECOND);
  });

  // KNOWN GAP. The rule (vault 29 section 2: "COUNTDOWN --> [*]: pause, stop or campaign not RUNNING") is not enforced:
  // the engine reads the Redis state gate and never re-reads the campaign status. This test is expected to FAIL today
  // (`it.fails`). When the rule is implemented, the test starts to fail, so convert it to a plain `it`.
  it.fails('KNOWN GAP (vault 29 section 2): a campaign moved to DONE in the campaign table ends a running chain at its next countdown', async () => {
    addContact('lead-1', '9001');
    addContact('lead-2', '9003');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const callId = callIdOf(0);

    campaign.status = 'DONE';
    events.subject.next(hangupA(callId, tenant));
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(1);
  });

  // Rules with no call site yet. Recorded here so the gap stays visible in every run.
  it.todo('KNOWN GAP (vault 30 section 5): the dialer calls canDialNext before every originate, so a pending disposition blocks the next dial');
  it.todo('KNOWN GAP (vault 28 section 1 and 29 section 1): a campaign upload feeds the dialer queue (DialerQueue.enqueue has no caller)');
});
