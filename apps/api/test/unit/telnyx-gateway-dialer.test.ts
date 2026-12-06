// Sprint 12 / vault 43: the dialer's PSTN gateway. An E.164 campaign call goes out through `telnyx` by default, the
// gateway is chosen from the closed list by PSTN_GATEWAY, and the outbound policy (spend cap) is checked before the
// originate. Real DialerService and EslCommands over a stub transport, fake timers, in-memory queue. No carrier.
import { randomUUID } from 'node:crypto';
import { EMPTY } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { parseTenantId, type TenantId } from '../../src/database/tenant-id.js';
import { DialerService } from '../../src/modules/dialer/dialer.service.js';
import type { DialerAgent, DialerCampaign, DialerContact } from '../../src/modules/dialer/dialer-ports.js';
import type { DialerQueuePort, DialerSessionFields } from '../../src/modules/dialer/dialer-queue.js';
import type { PresenceService } from '../../src/modules/presence/presence.service.js';
import { SpendCapReachedError } from '../../src/modules/billing/spend-cap.js';
import { EslCommands } from '../../src/modules/telephony/esl/esl-commands.js';

const NODE = '127.0.0.1:8021';
const LEAD = '+15551230001';
const DID = '+15557654321';
const SECOND = 1000;

/** In-memory queue with the contract of dialer-queue.ts, for the methods the engine calls. */
class MemoryQueue {
  state = new Map<string, string>();
  queue = new Map<string, Map<string, number>>();
  inflight = new Map<string, Map<string, number>>();
  sessions = new Map<string, DialerSessionFields>();
  private q(c: string): Map<string, number> {
    if (!this.queue.has(c)) this.queue.set(c, new Map());
    return this.queue.get(c)!;
  }
  private f(c: string): Map<string, number> {
    if (!this.inflight.has(c)) this.inflight.set(c, new Map());
    return this.inflight.get(c)!;
  }
  add(c: string, contactId: string, dueAtMs: number): void {
    this.q(c).set(contactId, dueAtMs);
  }
  async popDue(_t: TenantId, c: string, nowMs: number, leaseMs: number): Promise<string | null> {
    if ((this.state.get(c) ?? 'IDLE') !== 'RUNNING') return null;
    const due = [...this.q(c)].filter(([, s]) => s <= nowMs).sort((a, b) => a[1] - b[1])[0];
    if (!due) return null;
    this.q(c).delete(due[0]);
    this.f(c).set(due[0], nowMs + leaseMs);
    return due[0];
  }
  async schedule(_t: TenantId, c: string, contactId: string, dueAtMs: number): Promise<void> {
    this.f(c).delete(contactId);
    this.q(c).set(contactId, dueAtMs);
  }
  async complete(_t: TenantId, c: string, contactId: string): Promise<void> {
    this.f(c).delete(contactId);
  }
  async renewLease(): Promise<void> {}
  async reapExpired(): Promise<number> {
    return 0;
  }
  async getState(_t: TenantId, c: string) {
    return (this.state.get(c) ?? 'IDLE') as 'IDLE';
  }
  async setState(_t: TenantId, c: string, state: 'RUNNING' | 'PAUSED' | 'STOPPED'): Promise<void> {
    this.state.set(c, state);
  }
  async counts(_t: TenantId, c: string) {
    return { queued: this.q(c).size, inFlight: this.f(c).size };
  }
  async registerCampaign(): Promise<void> {}
  async listCampaigns() {
    return [];
  }
  async setSession(_t: TenantId, c: string, agent: string, s: DialerSessionFields): Promise<void> {
    this.sessions.set(`${c}:${agent}`, s);
  }
  async getSession(_t: TenantId, c: string, agent: string): Promise<DialerSessionFields | null> {
    return this.sessions.get(`${c}:${agent}`) ?? null;
  }
  async clearSession(_t: TenantId, c: string, agent: string): Promise<void> {
    this.sessions.delete(`${c}:${agent}`);
  }
}

describe('Telnyx gateway: the dialer places PSTN calls through the closed-list gateway (vault 43)', () => {
  let tenant: TenantId;
  let campaignId: string;
  let agentId: string;
  let campaign: DialerCampaign;
  let contacts: Map<string, DialerContact>;
  let queue: MemoryQueue;
  let api: Mock<(node: string, command: string) => Promise<string>>;
  let bgapi: Mock<(node: string, command: string) => Promise<string>>;
  let policy: { assertCanPlaceOutbound: Mock<(t: TenantId) => Promise<void>> };
  let savedGateway: string | undefined;

  const agent = (): DialerAgent => ({ userId: agentId, tenantSlug: 'devtest', sipUser: 'devtest-1001', extension: '1001' });

  function build(): DialerService {
    const directory = {
      findCampaign: vi.fn(async () => campaign),
      findContact: vi.fn(async (_t: TenantId, id: string) => contacts.get(id) ?? null),
    };
    const roster = { resolveAgent: vi.fn(async () => agent()) };
    const dnc = { isSuppressed: vi.fn(async () => false) };
    const presence = { orderRingGroupCandidates: vi.fn(async (_t: TenantId, _g: string, _s: string, m: unknown[]) => m) };
    const dids = { resolveOwnedDid: vi.fn(async () => DID) };
    const events = { events$: EMPTY, liveLegs$: EMPTY };
    return new DialerService(
      queue as unknown as DialerQueuePort,
      directory,
      dnc,
      { play: vi.fn() },
      roster,
      presence as unknown as PresenceService,
      new EslCommands({ api, bgapi }),
      events,
      [NODE],
      policy,
      dids,
    );
  }

  /** Lets the pending promise chain of the engine run under fake timers. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    savedGateway = process.env.PSTN_GATEWAY;
    delete process.env.PSTN_GATEWAY;
    tenant = parseTenantId(randomUUID());
    campaignId = randomUUID();
    agentId = randomUUID();
    campaign = {
      id: campaignId,
      name: 'Q4 outreach',
      status: 'RUNNING',
      ringGroupId: randomUUID(),
      pauseSeconds: 3,
      voicemailAudio: 'tone_stream://%(400,200,440)',
      callerDidId: randomUUID(),
    };
    contacts = new Map([['lead-1', { id: 'lead-1', phoneNumber: LEAD, fullName: 'Lead', customFields: {} }]]);
    queue = new MemoryQueue();
    queue.add(campaignId, 'lead-1', Date.now() - 1);
    api = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK');
    bgapi = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK Job-UUID: 1');
    policy = { assertCanPlaceOutbound: vi.fn(async () => undefined) };
  });

  afterEach(() => {
    if (savedGateway === undefined) delete process.env.PSTN_GATEWAY;
    else process.env.PSTN_GATEWAY = savedGateway;
    vi.useRealTimers();
  });

  it('with PSTN_GATEWAY unset, the E.164 lead is dialed through the telnyx gateway, and not vonage', async () => {
    const engine = build();
    engine.onModuleInit();
    try {
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      expect(bgapi).toHaveBeenCalledTimes(1);
      const cmd = String(bgapi.mock.calls[0]![1]);
      expect(cmd).toContain(`sofia/gateway/telnyx/${LEAD}`);
      expect(cmd).not.toContain('vonage');
      expect(cmd).toContain(`origination_caller_id_number=${DID}`);
    } finally {
      engine.onModuleDestroy();
    }
  });

  it('the outbound policy (spend cap) is checked before the telnyx originate, and the originate follows it', async () => {
    const engine = build();
    engine.onModuleInit();
    try {
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      expect(policy.assertCanPlaceOutbound).toHaveBeenCalledWith(tenant);
      expect(policy.assertCanPlaceOutbound.mock.invocationCallOrder[0]!).toBeLessThan(bgapi.mock.invocationCallOrder[0]!);
    } finally {
      engine.onModuleDestroy();
    }
  });

  it('a spend cap refusal sends nothing through telnyx: the lead is requeued, not dropped', async () => {
    policy.assertCanPlaceOutbound.mockRejectedValueOnce(new SpendCapReachedError());
    const engine = build();
    engine.onModuleInit();
    try {
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      expect(policy.assertCanPlaceOutbound).toHaveBeenCalledTimes(1);
      expect(bgapi).not.toHaveBeenCalled();
      expect(await queue.counts(tenant, campaignId)).toEqual({ queued: 1, inFlight: 0 });
    } finally {
      engine.onModuleDestroy();
    }
  });

  it('PSTN_GATEWAY=vonage selects the kept Vonage gateway from the closed list', async () => {
    process.env.PSTN_GATEWAY = 'vonage';
    const engine = build();
    engine.onModuleInit();
    try {
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      expect(String(bgapi.mock.calls[0]![1])).toContain(`sofia/gateway/vonage/${LEAD}`);
    } finally {
      engine.onModuleDestroy();
    }
  });

  it('PSTN_GATEWAY naming a gateway that is not on the closed list is refused at construction (boot fails, nothing is dialed)', () => {
    for (const bad of ['sip-evil', 'telnyx-evil', 'sofia/gateway/evil']) {
      process.env.PSTN_GATEWAY = bad;
      expect(() => build()).toThrow(/PSTN_GATEWAY must be one of: telnyx, vonage/);
    }
    expect(bgapi).not.toHaveBeenCalled();
    expect(policy.assertCanPlaceOutbound).not.toHaveBeenCalled();
  });

  it('an internal extension call does not use the PSTN gateway and does not consult the policy', async () => {
    contacts.set('lead-1', { id: 'lead-1', phoneNumber: '9001', fullName: 'Ext', customFields: {} });
    const engine = build();
    engine.onModuleInit();
    try {
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      expect(String(bgapi.mock.calls[0]![1])).toContain(' 9001 XML azidtalk_routing');
      expect(String(bgapi.mock.calls[0]![1])).not.toContain('sofia/gateway/');
      expect(policy.assertCanPlaceOutbound).not.toHaveBeenCalled();
    } finally {
      engine.onModuleDestroy();
    }
  });

  it('after a spend cap refusal, the lead is dialed through telnyx only once the cap allows it', async () => {
    policy.assertCanPlaceOutbound.mockRejectedValueOnce(new SpendCapReachedError());
    const engine = build();
    engine.onModuleInit();
    try {
      await engine.start(tenant, campaignId, agentId);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      expect(bgapi).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60 * SECOND + 1);
      await settle();
      expect(policy.assertCanPlaceOutbound).toHaveBeenCalledTimes(2);
      expect(String(bgapi.mock.calls[0]![1])).toContain(`sofia/gateway/telnyx/${LEAD}`);
    } finally {
      engine.onModuleDestroy();
    }
  });
});
