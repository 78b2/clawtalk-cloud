// Sprint 12 telephony completion, dialer: a campaign call to an E.164 lead goes out through the telnyx gateway with a
// tenant-owned DID as caller ID, only after the billing spend cap allows it; the voicemail drop hangs up the agent leg
// only after PLAYBACK_STOP on the lead leg. Real EslCommands over a fake transport, fake timers, in-memory queue.
import { randomUUID } from 'node:crypto';
import { EMPTY, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { CallEventSource, type CallEvent } from '../../src/common/contracts/index.js';
import { DialerService } from '../../src/modules/dialer/dialer.service.js';
import { EslVoicemailDropPlayer } from '../../src/modules/dialer/voicemail-drop-player.js';
import { OwnedDidDirectory, type DialerAgent, type DialerCampaign, type DialerContact } from '../../src/modules/dialer/dialer-ports.js';
import type { DialerQueuePort, DialerSessionFields } from '../../src/modules/dialer/dialer-queue.js';
import { parseTenantId, type TenantId } from '../../src/database/tenant-id.js';
import { SpendCapReachedError } from '../../src/modules/billing/spend-cap.js';
import { EslCommands } from '../../src/modules/telephony/esl/esl-commands.js';
import { PlaybackCompletion, type PlaybackEventChannel } from '../../src/modules/telephony/esl/playback-completion.js';
import type { PresenceService } from '../../src/modules/presence/presence.service.js';

const NODE = '127.0.0.1:8021';
const TONE = 'tone_stream://%(400,200,440)';
const LEAD = '+15551230001';
const DID = '+15557654321';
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
  async reapExpired(): Promise<number> {
    return 0;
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
class FakeChannel implements PlaybackEventChannel {
  readonly listeners = new Set<(raw: Record<string, unknown>, node: string) => void>();
  watchRawEvents(listener: (raw: Record<string, unknown>, node: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  ensurePlaybackEvents(): Promise<void> {
    return Promise.resolve();
  }
  emit(raw: Record<string, unknown>): void {
    for (const l of [...this.listeners]) l(raw, NODE);
  }
}

class FakeEvents extends CallEventSource {
  readonly subject = new Subject<CallEvent>();
  override readonly events$ = this.subject.asObservable();
  override readonly liveLegs$ = EMPTY;
}

describe('telephony completion: PSTN originate, outbound policy and voicemail drop completion', () => {
  let tenant: TenantId;
  let campaignId: string;
  let agentId: string;
  let campaign: { -readonly [K in keyof DialerCampaign]: DialerCampaign[K] };
  let contacts: Map<string, DialerContact>;
  let queue: MemoryQueue;
  let api: Mock<(node: string, command: string) => Promise<string>>;
  let bgapi: Mock<(node: string, command: string) => Promise<string>>;
  let commands: EslCommands;
  let channel: FakeChannel;
  let events: FakeEvents;
  let engine: DialerService;
  let policy: { assertCanPlaceOutbound: Mock<(t: TenantId) => Promise<void>> };
  let resolveOwnedDid: Mock<(t: TenantId, didId: string) => Promise<string | null>>;
  /** The one DID of this tenant. Any other id is a DID the tenant does not own (or that does not exist). */
  let ownedDidId: string;
  let withPolicy: boolean;

  const agent = (): DialerAgent => ({ userId: agentId, tenantSlug: 'devtest', sipUser: 'devtest-1001', extension: '1001' });

  function addContact(id: string, phoneNumber: string): void {
    contacts.set(id, { id, phoneNumber, fullName: `Lead ${id}`, customFields: {} });
    void queue.enqueue(tenant, campaignId, [{ contactId: id, dueAtMs: Date.now() - 1 }]);
  }

  function callIdOf(n: number): string {
    const cmd = String(bgapi.mock.calls[n]?.[1] ?? '');
    const m = /origination_uuid=([0-9a-f-]{36})/.exec(cmd);
    if (!m) throw new Error(`no originate #${n}: ${cmd}`);
    return m[1]!;
  }

  /** Lets the pending promise chain of the engine run under fake timers. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
  }

  function build(): DialerService {
    const directory = {
      findCampaign: vi.fn(async (_t: TenantId, id: string) => (id === campaignId ? campaign : null)),
      findContact: vi.fn(async (_t: TenantId, id: string) => contacts.get(id) ?? null),
    };
    const dids = { resolveOwnedDid } as unknown as OwnedDidDirectory;
    const roster = {
      resolveAgent: vi.fn(async (_t: TenantId, _g: string, userId: string) => (userId === agentId ? agent() : null)),
    };
    const dnc = { isSuppressed: vi.fn(async () => false) };
    const presence = {
      orderRingGroupCandidates: vi.fn(async (_t: TenantId, _g: string, _s: string, members: unknown[]) => members),
    };
    const player = new EslVoicemailDropPlayer(commands, new PlaybackCompletion(channel));
    return new DialerService(
      queue,
      directory,
      dnc,
      player,
      roster,
      presence as unknown as PresenceService,
      commands,
      events,
      [NODE],
      withPolicy ? policy : undefined,
      dids,
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    tenant = parseTenantId(randomUUID());
    campaignId = randomUUID();
    agentId = randomUUID();
    ownedDidId = randomUUID();
    campaign = {
      id: campaignId,
      name: 'Q4 outreach',
      status: 'RUNNING',
      ringGroupId: randomUUID(),
      pauseSeconds: 3,
      voicemailAudio: TONE,
      callerDidId: ownedDidId,
    };
    contacts = new Map();
    queue = new MemoryQueue();
    api = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK');
    bgapi = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK Job-UUID: 1');
    commands = new EslCommands({ api, bgapi });
    channel = new FakeChannel();
    events = new FakeEvents();
    policy = { assertCanPlaceOutbound: vi.fn(async () => undefined) };
    resolveOwnedDid = vi.fn(async (_t: TenantId, didId: string) => (didId === ownedDidId ? DID : null));
    withPolicy = true;
    engine = build();
    engine.onModuleInit();
  });

  afterEach(() => {
    engine.onModuleDestroy();
    vi.useRealTimers();
  });

  describe('PSTN originate', () => {
    it('a campaign call to an E.164 lead goes out through the telnyx gateway with the tenant DID as caller ID', async () => {
      addContact('lead-1', LEAD);
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);

      expect(bgapi).toHaveBeenCalledTimes(1);
      const cmd = String(bgapi.mock.calls[0]![1]);
      const callId = callIdOf(0);
      expect(cmd).toContain(
        `&bridge({azid_tenant_slug=devtest,azid_call_id=${callId},origination_caller_id_number=${DID}}sofia/gateway/telnyx/${LEAD})`,
      );
      expect(cmd).toContain(`origination_uuid=${callId}`);
      expect(resolveOwnedDid).toHaveBeenCalledWith(tenant, campaign.callerDidId);
    });

    it('the outbound policy is consulted before every PSTN originate', async () => {
      addContact('lead-1', LEAD);
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);

      expect(policy.assertCanPlaceOutbound).toHaveBeenCalledWith(tenant);
      expect(policy.assertCanPlaceOutbound.mock.invocationCallOrder[0]!).toBeLessThan(bgapi.mock.invocationCallOrder[0]!);
    });

    it('a spend cap refusal means nothing is originated: the contact is requeued with a backoff, not dropped', async () => {
      addContact('lead-1', LEAD);
      policy.assertCanPlaceOutbound.mockRejectedValueOnce(new SpendCapReachedError());
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);

      expect(bgapi).not.toHaveBeenCalled();
      expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });
    });

    it('a caller ID that is not a DID owned by this tenant refuses the call before the policy and the originate', async () => {
      addContact('lead-1', LEAD);
      campaign.callerDidId = randomUUID(); // not this tenant's DID
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);

      expect(bgapi).not.toHaveBeenCalled();
      expect(policy.assertCanPlaceOutbound).not.toHaveBeenCalled();
      expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });
    });

    it('a PSTN lead on a campaign with no caller DID is never originated', async () => {
      addContact('lead-1', LEAD);
      campaign.callerDidId = null;
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);

      expect(bgapi).not.toHaveBeenCalled();
      expect(resolveOwnedDid).not.toHaveBeenCalled();
    });

    it('without a bound outbound policy a PSTN originate is refused (fail closed)', async () => {
      engine.onModuleDestroy();
      withPolicy = false;
      engine = build();
      engine.onModuleInit();
      addContact('lead-1', LEAD);
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);

      expect(bgapi).not.toHaveBeenCalled();
    });

    it('an internal extension still goes through originateToSipUser and does not consult the policy', async () => {
      addContact('lead-1', '9001');
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);

      expect(bgapi).toHaveBeenCalledTimes(1);
      expect(String(bgapi.mock.calls[0]![1])).toContain(' 9001 XML azidtalk_routing');
      expect(policy.assertCanPlaceOutbound).not.toHaveBeenCalled();
    });
  });

  describe('voicemail drop completion', () => {
    it('the agent leg is hung up only after PLAYBACK_STOP on the lead leg', async () => {
      addContact('lead-1', LEAD);
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      const callId = callIdOf(0);
      const leadLeg = '5c0d2e7f-2222-4b3c-9d4e-89abcdef0123';

      const drop = engine.voicemailDrop(tenant, campaignId, agentId);
      await settle();
      expect(api).toHaveBeenCalledWith(NODE, `uuid_broadcast ${callId} ${TONE} bleg`);
      expect(api).not.toHaveBeenCalledWith(NODE, `uuid_kill ${callId} NORMAL_CLEARING`);

      channel.emit({ 'Event-Name': 'PLAYBACK_STOP', 'Unique-ID': leadLeg, variable_azid_call_id: callId });
      await expect(drop).resolves.toEqual({ status: 'dropped' });
      expect(api).toHaveBeenCalledWith(NODE, `uuid_kill ${callId} NORMAL_CLEARING`);
    });

    it('no PLAYBACK_STOP within the bound: nothing is hung up and the drop reports playback_timeout', async () => {
      addContact('lead-1', LEAD);
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      const callId = callIdOf(0);

      const drop = engine.voicemailDrop(tenant, campaignId, agentId);
      const outcome = drop.then(
        () => 'resolved',
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(60 * SECOND + 1);
      expect(await outcome).toMatchObject({ code: 'playback_timeout' });
      expect(api).not.toHaveBeenCalledWith(NODE, `uuid_kill ${callId} NORMAL_CLEARING`);
    });

    it('a PLAYBACK_STOP of the agent leg does not complete the drop', async () => {
      addContact('lead-1', LEAD);
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      const callId = callIdOf(0);

      const drop = engine.voicemailDrop(tenant, campaignId, agentId);
      const outcome = drop.then(
        () => 'resolved',
        (err: unknown) => err,
      );
      await settle();
      channel.emit({ 'Event-Name': 'PLAYBACK_STOP', 'Unique-ID': callId, variable_azid_call_id: callId });
      await settle();
      expect(api).not.toHaveBeenCalledWith(NODE, `uuid_kill ${callId} NORMAL_CLEARING`);
      await vi.advanceTimersByTimeAsync(60 * SECOND + 1);
      expect(await outcome).toMatchObject({ code: 'playback_timeout' });
    });

    it('a playback command refused by FreeSWITCH is playback_unavailable and the agent stays on the call', async () => {
      addContact('lead-1', LEAD);
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      const callId = callIdOf(0);
      api.mockImplementation(async (_node: string, command: string) => {
        if (command.startsWith('uuid_broadcast')) throw new Error('ESL node is not connected');
        return '+OK';
      });

      await expect(engine.voicemailDrop(tenant, campaignId, agentId)).rejects.toMatchObject({ code: 'playback_unavailable' });
      expect(api).not.toHaveBeenCalledWith(NODE, `uuid_kill ${callId} NORMAL_CLEARING`);
    });
  });
});
