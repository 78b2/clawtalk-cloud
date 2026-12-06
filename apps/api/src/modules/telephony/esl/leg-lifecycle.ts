import type { CallEvent, CallStarted } from '../../../common/contracts/index.js';
import type { MappedEvent } from './esl-mapper.js';

const ACTIVE_TTL_MS = 12 * 60 * 60 * 1000;
const ENDED_TTL_MS = 10 * 60 * 1000;
const MAX_LEGS = 100_000;

interface LegState {
  readonly seen: Set<CallEvent['type']>;
  ended: boolean;
  expiresAt: number;
}

/**
 * Per-leg event lifecycle, keyed on the channel UUID (`legId`). Turns FreeSWITCH's at-least-once, partly
 * tenant-less channel events into a clean `call.started -> [answered] -> [bridged] -> call.hungup` sequence:
 *
 * - **Exactly one `call.started` per leg**, emitted from the leg's FIRST tenant-bearing event. An inbound A-leg's
 *   CHANNEL_CREATE fires before the dialplan exports `azid_tenant_slug`, so it is dropped (D20). Its first
 *   slug-bearing event (CHANNEL_ANSWER, CHANNEL_BRIDGE or CHANNEL_HANGUP_COMPLETE) gets a `call.started` in front,
 *   with `at` = `Caller-Channel-Created-Time` (when the leg really began). B-legs and originated legs carry the
 *   exported slug at create time, so their real CHANNEL_CREATE is used.
 * - **Duplicates are dropped** per (legId, type), e.g. a CHANNEL_HANGUP_COMPLETE replayed after an ESL reconnect.
 * - **Nothing after hangup**: once a leg has hung up, any late or replayed event for it is dropped.
 *
 * Memory is bounded: active legs are forgotten after 12 h, ended legs after 10 min, at most 100 000 legs (oldest
 * first). Forgetting only weakens dedupe; consumers stay idempotent on `legId` (CDR `leg_uuid` is UNIQUE).
 */
export class LegLifecycle {
  private readonly legs = new Map<string, LegState>();

  constructor(private readonly now: () => number = Date.now) {}

  get size(): number {
    return this.legs.size;
  }

  /** Returns the events to publish, in order (0, 1 or 2). */
  accept(mapped: MappedEvent): CallEvent[] {
    const { event } = mapped;
    const now = this.now();
    this.sweep(now);

    let state = this.legs.get(event.legId);
    if (state && state.expiresAt <= now) {
      this.legs.delete(event.legId);
      state = undefined;
    }
    if (state?.ended || state?.seen.has(event.type)) return [];

    const out: CallEvent[] = [];
    if (!state) {
      state = { seen: new Set(), ended: false, expiresAt: now + ACTIVE_TTL_MS };
      this.remember(event.legId, state);
      if (event.type !== 'call.started') {
        const started: CallStarted = {
          type: 'call.started',
          tenantId: event.tenantId,
          callId: event.callId,
          legId: event.legId,
          leg: event.leg,
          sipUser: event.sipUser,
          caller: event.caller,
          destination: event.destination,
          node: event.node,
          at: mapped.channelCreatedAt ?? event.at,
        };
        out.push(started);
        state.seen.add('call.started');
      }
    }

    state.seen.add(event.type);
    if (event.type === 'call.hungup') {
      state.ended = true;
      state.expiresAt = now + ENDED_TTL_MS;
    }
    out.push(event);
    return out;
  }

  private remember(legId: string, state: LegState): void {
    this.legs.set(legId, state);
    while (this.legs.size > MAX_LEGS) {
      const oldest = this.legs.keys().next().value;
      if (oldest === undefined) break;
      this.legs.delete(oldest);
    }
  }

  /** Drops expired legs from the front of the map (amortized; insertion order approximates age). */
  private sweep(now: number): void {
    let budget = 32;
    for (const [legId, state] of this.legs) {
      if (budget-- <= 0) break;
      if (state.expiresAt > now) continue;
      this.legs.delete(legId);
    }
  }
}
