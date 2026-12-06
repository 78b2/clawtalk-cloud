// Spec 25 (Sprint 7 tasks 7.5-7.7) registry of answered agent legs that a supervisor may listen to (U).
// Keyed on the channel UUID. Duplicate, out-of-order, post-hangup and reconnect events must not invent or keep a leg.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CallEvent, LiveLegs } from '../../src/common/contracts/call-events.js';
import type { TenantId } from '../../src/database/tenant-id.js';
import { ActiveAgentLegs } from '../../src/modules/supervisor/active-agent-legs.js';

const T1 = randomUUID() as TenantId;
const T2 = randomUUID() as TenantId;
const NODE = '127.0.0.1:8021';
const OTHER_NODE = '127.0.0.1:8022';
const SIP = 'devtest-1001';

interface LegOverrides {
  tenantId?: TenantId;
  sipUser?: string | null;
  node?: string;
}

function base(legId: string, over: LegOverrides = {}) {
  return {
    tenantId: T1,
    callId: legId,
    legId,
    leg: 'A' as const,
    sipUser: SIP,
    caller: null,
    destination: null,
    node: NODE,
    at: new Date(),
    ...over,
  };
}

const started = (legId: string, over: LegOverrides = {}): CallEvent => ({ ...base(legId, over), type: 'call.started' });
const answered = (legId: string, over: LegOverrides = {}): CallEvent => ({ ...base(legId, over), type: 'call.answered' });
const bridged = (legId: string, over: LegOverrides = {}): CallEvent => ({ ...base(legId, over), type: 'call.bridged' });
const hungup = (legId: string, over: LegOverrides = {}): CallEvent => ({
  ...base(legId, over),
  type: 'call.hungup',
  cause: 'NORMAL_CLEARING',
  startedAt: new Date(),
  answeredAt: null,
  endedAt: new Date(),
  billsec: 0,
});

describe('ActiveAgentLegs (spec 25)', () => {
  it('a leg is targetable only once it is answered, and a bridged leg counts as answered', () => {
    const legs = new ActiveAgentLegs();
    const leg = randomUUID();
    legs.apply(started(leg));
    expect(legs.findAnswered(T1, SIP)).toBeNull();
    legs.apply(answered(leg));
    expect(legs.findAnswered(T1, SIP)).toEqual({ legId: leg, node: NODE });

    const other = randomUUID();
    legs.apply(started(other));
    legs.apply(bridged(other));
    expect(legs.findAnswered(T1, SIP)?.legId).toBe(other);
  });

  it('duplicate and out-of-order events are idempotent: an answer that arrives first is not undone by a late start', () => {
    const legs = new ActiveAgentLegs();
    const leg = randomUUID();
    legs.apply(answered(leg));
    legs.apply(started(leg));
    legs.apply(answered(leg));
    legs.apply(answered(leg));
    expect(legs.findAnswered(T1, SIP)).toEqual({ legId: leg, node: NODE });
  });

  it('a hangup removes the leg, and a late or duplicate answer for that leg cannot revive it', () => {
    const legs = new ActiveAgentLegs();
    const leg = randomUUID();
    legs.apply(started(leg));
    legs.apply(answered(leg));
    legs.apply(hungup(leg));
    expect(legs.findAnswered(T1, SIP)).toBeNull();
    legs.apply(answered(leg));
    legs.apply(started(leg));
    expect(legs.findAnswered(T1, SIP)).toBeNull();
  });

  it('legs are tenant-bound: another tenant with the same SIP User string sees nothing', () => {
    const legs = new ActiveAgentLegs();
    const leg = randomUUID();
    legs.apply(answered(leg));
    expect(legs.findAnswered(T1, SIP)).not.toBeNull();
    expect(legs.findAnswered(T2, SIP)).toBeNull();
  });

  it('ignores legs that carry no SIP User (a supervisor leg or a PSTN leg is never an agent)', () => {
    const legs = new ActiveAgentLegs();
    const leg = randomUUID();
    legs.apply(answered(leg, { sipUser: null }));
    expect(legs.findAnswered(T1, SIP)).toBeNull();
  });

  it('when an agent has two answered legs (a transfer), the most recently answered one wins', () => {
    const legs = new ActiveAgentLegs();
    const first = randomUUID();
    const second = randomUUID();
    legs.apply(answered(first));
    legs.apply(answered(second));
    expect(legs.findAnswered(T1, SIP)?.legId).toBe(second);
    legs.apply(hungup(second));
    expect(legs.findAnswered(T1, SIP)?.legId).toBe(first);
  });

  it('a reconnect snapshot removes the legs of that node that no longer exist, and keeps the rest', () => {
    const legs = new ActiveAgentLegs();
    const live = randomUUID();
    const lost = randomUUID();
    const elsewhere = randomUUID();
    legs.apply(answered(live));
    legs.apply(answered(lost));
    legs.apply(answered(elsewhere, { node: OTHER_NODE, sipUser: 'devtest-1002' }));
    const snapshot: LiveLegs = { node: NODE, legIds: new Set([live]) };
    legs.reconcile(snapshot);
    expect(legs.findAnswered(T1, SIP)?.legId).toBe(live);
    expect(legs.findAnswered(T1, SIP)?.node).toBe(NODE);
    // The leg on the other node is not in this node's snapshot and must survive it.
    expect(legs.findAnswered(T1, 'devtest-1002')).toEqual({ legId: elsewhere, node: OTHER_NODE });
  });

  it('the registry is bounded: forgotten legs do not grow without limit', () => {
    const legs = new ActiveAgentLegs();
    for (let i = 0; i < 20_000; i++) {
      const leg = randomUUID();
      legs.apply(answered(leg));
      legs.apply(hungup(leg));
    }
    expect(legs.size).toBeLessThan(20_000);
  });
});
