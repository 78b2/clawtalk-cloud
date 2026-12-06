// Sprint 8 tasks 8.4 (auto-dial countdown) and 8.5 (voicemail drop), plus DNC. Pure unit test: fake timers, an
// in-memory queue with the same contract as the Redis one (the Lua is proven in test/int/dialer-queue.int.test.ts),
// and the REAL EslCommands over a fake transport, so every command the engine sends is validated by it.
import { randomUUID } from 'node:crypto';
import { EMPTY, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { CallEventSource, type CallEvent } from '../../src/common/contracts/index.js';
import { DependencyUnavailableError } from '../../src/common/contracts/index.js';
import { DialerService } from '../../src/modules/dialer/dialer.service.js';
import {
  PlaybackUnavailableError,
  type DialerAgent,
  type DialerCampaign,
  type DialerContact,
  type DncChecker,
  type VoicemailDropPlayer,
} from '../../src/modules/dialer/dialer-ports.js';
import type { DialerQueuePort, DialerSessionFields } from '../../src/modules/dialer/dialer-queue.js';
import { parseTenantId, type TenantId } from '../../src/database/tenant-id.js';
import { EslCommands } from '../../src/modules/telephony/esl/esl-commands.js';
import type { PresenceService } from '../../src/modules/presence/presence.service.js';

const NODE = '127.0.0.1:8021';
const TONE = 'tone_stream://%(400,200,440)';
const SECOND = 1000;

// --- in-memory queue with the same contract as dialer-queue.ts ----------------------------------------------------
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

// --- fixtures -----------------------------------------------------------------------------------------------------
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

describe('8.4 / 8.5 dialer engine (countdown, DNC, stop, voicemail drop)', () => {
  let tenant: TenantId;
  let campaignId: string;
  let agentId: string;
  let campaign: { -readonly [K in keyof DialerCampaign]: DialerCampaign[K] };
  let contacts: Map<string, DialerContact>;
  let queue: MemoryQueue;
  let api: Mock<(node: string, command: string) => Promise<string>>;
  let bgapi: Mock<(node: string, command: string) => Promise<string>>;
  let commands: EslCommands;
  let dnc: { isSuppressed: ReturnType<typeof vi.fn> };
  let player: { play: ReturnType<typeof vi.fn> };
  let presence: { orderRingGroupCandidates: ReturnType<typeof vi.fn> };
  let events: FakeEvents;
  let engine: DialerService;
  let suppressed: Set<string>;
  let agentAvailable: boolean;

  const agent = (): DialerAgent => ({ userId: agentId, tenantSlug: 'devtest', sipUser: 'devtest-1001', extension: '1001' });

  function addContact(id: string, phoneNumber: string): void {
    contacts.set(id, { id, phoneNumber, fullName: `Lead ${id}`, customFields: { budget: '50k' } });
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
    };
    contacts = new Map();
    suppressed = new Set();
    agentAvailable = true;
    queue = new MemoryQueue();
    api = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK');
    bgapi = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK Job-UUID: 1');
    commands = new EslCommands({ api, bgapi });
    dnc = { isSuppressed: vi.fn(async (_t: TenantId, _c: string, phone: string) => suppressed.has(phone)) };
    player = { play: vi.fn(async () => undefined) };
    presence = {
      orderRingGroupCandidates: vi.fn(async (_t: TenantId, _g: string, _s: string, members: unknown[]) =>
        agentAvailable ? members : [],
      ),
    };
    events = new FakeEvents();
    const directory = {
      findCampaign: vi.fn(async (_t: TenantId, id: string) => (id === campaignId ? campaign : null)),
      findContact: vi.fn(async (_t: TenantId, id: string) => contacts.get(id) ?? null),
    };
    const roster = {
      resolveAgent: vi.fn(async (_t: TenantId, _g: string, userId: string) => (userId === agentId ? agent() : null)),
    };
    engine = new DialerService(
      queue,
      directory,
      dnc as unknown as DncChecker,
      player as unknown as VoicemailDropPlayer,
      roster,
      presence as unknown as PresenceService,
      commands,
      events,
      [NODE],
    );
    engine.onModuleInit();
  });

  afterEach(() => {
    engine.onModuleDestroy();
    vi.useRealTimers();
  });

  it('8.4 the first call waits for the campaign pause (3 s) and is enforced to the millisecond', async () => {
    addContact('lead-1', '9001');
    await engine.start(tenant, campaignId, agentId);

    await vi.advanceTimersByTimeAsync(3 * SECOND - 1);
    expect(bgapi).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(bgapi).toHaveBeenCalledTimes(1);
    const cmd = String(bgapi.mock.calls[0]![1]);
    expect(cmd).toContain('azid_sip_user=devtest-1001');
    expect(cmd).toContain('azid_tenant_slug=devtest');
    expect(cmd).toContain(' 9001 XML azidtalk_routing');
  });

  it('8.4 after a call ends, the next call waits the same pause; a B-leg hangup does not count as the end', async () => {
    campaign.pauseSeconds = 10;
    addContact('lead-1', '9001');
    addContact('lead-2', '9003');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(1);
    const callId = callIdOf(0);

    // The lead leg hanging up is not the agent leg ending: no countdown yet.
    events.subject.next({ ...hangupA(callId, tenant), leg: 'B', legId: randomUUID() });
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(1);

    events.subject.next(hangupA(callId, tenant));
    await vi.advanceTimersByTimeAsync(10 * SECOND - 1);
    expect(bgapi).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(bgapi).toHaveBeenCalledTimes(2);
    expect(String(bgapi.mock.calls[1]![1])).toContain(' 9003 XML azidtalk_routing');
    // The first contact left the lease set when its call ended, so it is not dialed again.
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 0, inFlight: 1 });
  });

  it('8.4 a campaign pause below 3 s is raised to 3 s', async () => {
    campaign.pauseSeconds = 0;
    addContact('lead-1', '9001');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND - 1);
    expect(bgapi).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(bgapi).toHaveBeenCalledTimes(1);
  });

  it('8.4 a campaign pause above 30 s is capped at 30 s', async () => {
    campaign.pauseSeconds = 99;
    addContact('lead-1', '9001');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(30 * SECOND - 1);
    expect(bgapi).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(bgapi).toHaveBeenCalledTimes(1);
  });

  it('DNC: a suppressed contact is never originated, is dropped from the queue, and the next contact is dialed', async () => {
    suppressed.add('9002');
    addContact('lead-dnc', '9002');
    addContact('lead-ok', '9001');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);

    expect(dnc.isSuppressed).toHaveBeenCalledWith(tenant, campaignId, '9002');
    expect(bgapi).toHaveBeenCalledTimes(1);
    expect(String(bgapi.mock.calls[0]![1])).toContain(' 9001 XML azidtalk_routing');
    expect(String(bgapi.mock.calls[0]![1])).not.toContain('9002');
    // The suppressed contact is gone for good (not requeued); only the dialed one is leased.
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 0, inFlight: 1 });
  });

  it('DNC: when the check cannot be made, nothing is dialed and the contact is requeued, not dropped', async () => {
    addContact('lead-1', '9001');
    dnc.isSuppressed.mockRejectedValueOnce(new DependencyUnavailableError('redis'));
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);

    expect(bgapi).not.toHaveBeenCalled();
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });

    // The engine retries the same contact after its backoff, and dials once the check answers.
    await vi.advanceTimersByTimeAsync(120 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(1);
  });

  it('stop: a campaign that was stopped before its first countdown dials nothing', async () => {
    addContact('lead-1', '9001');
    await engine.start(tenant, campaignId, agentId);
    await engine.stop(tenant, campaignId, agentId);

    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(bgapi).not.toHaveBeenCalled();
    expect(await queue.getState(tenant, campaignId)).toBe('STOPPED');
  });

  it('stop: a stopped campaign dials nothing more, even after the active call ends', async () => {
    addContact('lead-1', '9001');
    addContact('lead-2', '9003');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const callId = callIdOf(0);

    await engine.stop(tenant, campaignId, agentId);
    events.subject.next(hangupA(callId, tenant));
    await vi.advanceTimersByTimeAsync(60 * SECOND);

    expect(bgapi).toHaveBeenCalledTimes(1);
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });
  });

  it('pause stops dialing; a later start resumes it after the countdown', async () => {
    addContact('lead-1', '9001');
    await engine.start(tenant, campaignId, agentId);
    await engine.pause(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(bgapi).not.toHaveBeenCalled();

    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(1);
  });

  it('an agent who is not available (not ONLINE, or already on a call) is not dialed; the engine waits and retries', async () => {
    addContact('lead-1', '9001');
    agentAvailable = false;
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(bgapi).not.toHaveBeenCalled();
    expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });

    agentAvailable = true;
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(bgapi).toHaveBeenCalledTimes(1);
  });

  it('a campaign in DRAFT or DONE cannot start, and a campaign with no agent group cannot start', async () => {
    addContact('lead-1', '9001');
    for (const status of ['DRAFT', 'DONE'] as const) {
      campaign.status = status;
      await expect(engine.start(tenant, campaignId, agentId)).rejects.toMatchObject({ code: 'campaign_not_ready' });
    }
    campaign.status = 'RUNNING';
    campaign.ringGroupId = null;
    await expect(engine.start(tenant, campaignId, agentId)).rejects.toMatchObject({ code: 'campaign_not_ready' });
    expect(await queue.getState(tenant, campaignId)).not.toBe('RUNNING');
    expect(bgapi).not.toHaveBeenCalled();
  });

  it('an agent outside the campaign ring group cannot start the campaign', async () => {
    addContact('lead-1', '9001');
    await expect(engine.start(tenant, campaignId, randomUUID())).rejects.toMatchObject({ code: 'forbidden' });
    expect(await queue.getState(tenant, campaignId)).not.toBe('RUNNING');
  });

  it('status reports the state, the queue counts, the countdown and the current contact card', async () => {
    addContact('lead-1', '9001');
    addContact('lead-2', '9003');
    await engine.start(tenant, campaignId, agentId);
    const countdown = await engine.status(tenant, campaignId, agentId);
    expect(countdown).toMatchObject({ state: 'RUNNING', queued: 2, inFlight: 0, session: { phase: 'COUNTDOWN' } });
    expect(countdown.session?.nextDialAt).toBe(new Date(Date.now() + 3 * SECOND).toISOString());

    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const inCall = await engine.status(tenant, campaignId, agentId);
    expect(inCall).toMatchObject({
      state: 'RUNNING',
      queued: 1,
      inFlight: 1,
      session: { phase: 'IN_CALL', contact: { contactId: 'lead-1', fullName: 'Lead lead-1', phoneNumber: '9001' } },
    });
  });

  it('8.5 voicemail drop plays the campaign audio to the lead first, then hangs up only the agent leg', async () => {
    addContact('lead-1', '9001');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const callId = callIdOf(0);

    const res = await engine.voicemailDrop(tenant, campaignId, agentId);
    expect(res).toEqual({ status: 'dropped' });
    expect(player.play).toHaveBeenCalledWith({ node: NODE, agentCallId: callId, audio: TONE });
    expect(api).toHaveBeenCalledWith(NODE, `uuid_kill ${callId} NORMAL_CLEARING`);
    expect(player.play.mock.invocationCallOrder[0]!).toBeLessThan(api.mock.invocationCallOrder[0]!);
  });

  it('8.5 refuses any audio outside the closed alphabet before sending a single command', async () => {
    addContact('lead-1', '9001');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);

    for (const bad of ['tone_stream://${api(rm -rf /)}', '/var/lib/freeswitch/vm.wav', 'file.wav', '', null]) {
      campaign.voicemailAudio = bad;
      await expect(engine.voicemailDrop(tenant, campaignId, agentId)).rejects.toMatchObject({ code: 'voicemail_audio_invalid' });
    }
    expect(player.play).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
  });

  it('8.5 when playback is not available, the drop is refused and the agent stays on the call', async () => {
    addContact('lead-1', '9001');
    await engine.start(tenant, campaignId, agentId);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    player.play.mockRejectedValueOnce(new PlaybackUnavailableError());

    await expect(engine.voicemailDrop(tenant, campaignId, agentId)).rejects.toMatchObject({ code: 'playback_unavailable' });
    expect(api).not.toHaveBeenCalled();
  });

  it('8.5 a voicemail drop needs a call in progress', async () => {
    addContact('lead-1', '9001');
    await engine.start(tenant, campaignId, agentId);
    await expect(engine.voicemailDrop(tenant, campaignId, agentId)).rejects.toMatchObject({ code: 'no_active_call' });
    expect(player.play).not.toHaveBeenCalled();
  });
});
