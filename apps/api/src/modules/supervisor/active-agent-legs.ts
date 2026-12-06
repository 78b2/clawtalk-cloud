import type { CallEvent, LiveLegs } from '../../common/contracts/call-events.js';
import type { TenantId } from '../../database/tenant-id.js';

/** Hung-up legs remembered so a late or duplicate event cannot revive them. Bounded: the oldest is forgotten first. */
const TOMBSTONE_MAX = 5_000;

export interface AnsweredLeg {
  /** The agent channel's Unique-ID (lower case). This is the `&eavesdrop` / `&three_way` target. */
  readonly legId: string;
  /** The FreeSWITCH node (`host:port`) the channel lives on. */
  readonly node: string;
}

interface LegEntry {
  readonly tenantId: TenantId;
  readonly sipUser: string;
  readonly node: string;
  answered: boolean;
  answeredSeq: number;
}

/**
 * The agent channels a supervisor may act on (spec 25). Keyed on the channel UUID (`legId`), fed by the ESL bridge's
 * `CallEventSource`:
 * - Only a leg that carries a SIP User is tracked (an agent's softphone leg). It is targetable once it is answered
 *   (`call.answered` or `call.bridged`), never while it only rings.
 * - Idempotent: a duplicate or out-of-order event changes nothing. An answer that arrives before its start is kept.
 * - A hangup forgets the leg and tombstones it, so a late duplicate event cannot bring it back.
 * - A reconnect snapshot (`liveLegs$`) forgets the legs of that node that no longer exist.
 * - Tenant-bound: a lookup only ever sees legs of the tenant that the bridge resolved for them.
 */
export class ActiveAgentLegs {
  private readonly legs = new Map<string, LegEntry>();
  /** Insertion-ordered, so the oldest tombstone is evicted first. */
  private readonly gone = new Set<string>();
  private seq = 0;

  /** Entries held (live legs plus tombstones). Bounded by the live calls plus {@link TOMBSTONE_MAX}. */
  get size(): number {
    return this.legs.size + this.gone.size;
  }

  apply(ev: CallEvent): void {
    const legId = ev.legId;
    if (ev.type === 'call.hungup') {
      this.legs.delete(legId);
      this.tombstone(legId);
      return;
    }
    if (this.gone.has(legId) || !ev.sipUser) return;

    let entry = this.legs.get(legId);
    if (!entry) {
      entry = { tenantId: ev.tenantId, sipUser: ev.sipUser, node: ev.node, answered: false, answeredSeq: 0 };
      this.legs.set(legId, entry);
    }
    if ((ev.type === 'call.answered' || ev.type === 'call.bridged') && !entry.answered) {
      entry.answered = true;
      entry.answeredSeq = ++this.seq;
    }
  }

  reconcile(live: LiveLegs): void {
    for (const [legId, entry] of this.legs) {
      if (entry.node === live.node && !live.legIds.has(legId)) this.legs.delete(legId);
    }
  }

  /** The agent's most recently answered leg in this tenant, or null when the agent is not on an answered call. */
  findAnswered(tenantId: TenantId, sipUser: string): AnsweredLeg | null {
    let best: { legId: string; entry: LegEntry } | null = null;
    for (const [legId, entry] of this.legs) {
      if (!entry.answered || entry.tenantId !== tenantId || entry.sipUser !== sipUser) continue;
      if (best === null || entry.answeredSeq > best.entry.answeredSeq) best = { legId, entry };
    }
    return best === null ? null : { legId: best.legId, node: best.entry.node };
  }

  private tombstone(legId: string): void {
    this.gone.delete(legId);
    this.gone.add(legId);
    while (this.gone.size > TOMBSTONE_MAX) {
      const oldest = this.gone.values().next().value;
      if (oldest === undefined) break;
      this.gone.delete(oldest);
    }
  }
}
