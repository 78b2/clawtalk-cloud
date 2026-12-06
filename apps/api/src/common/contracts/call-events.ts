import type { Observable } from 'rxjs';
import type { TenantId } from '../../database/tenant-id.js';

export type CallLeg = 'A' | 'B';

/**
 * Fields every CallEvent carries (spec 21 §6 "ESL to domain").
 * - `tenantId` comes ONLY from the channel variable `azid_tenant_slug` resolved by `tenant_id_by_slug` (D20).
 * - `callId` = `variable_azid_call_id` (the A-leg Unique-ID); `legId` = this channel's `Unique-ID`.
 * - `leg` = 'A' when `callId === legId`, else 'B'.
 * - `sipUser` = `variable_azid_sip_user` only if it is `<that tenant's slug>-<ext>`, else null.
 * - `node` = the `FS_ESL_NODES` entry (`host:port`) the event came from.
 * - `at` = the event's own timestamp (`Event-Date-Timestamp`, µs), not the receive time.
 */
export interface CallEventBase {
  readonly tenantId: TenantId;
  readonly callId: string;
  readonly legId: string;
  readonly leg: CallLeg;
  readonly sipUser: string | null;
  /** `Caller-Caller-ID-Number`. */
  readonly caller: string | null;
  /** `Caller-Destination-Number`. */
  readonly destination: string | null;
  readonly node: string;
  readonly at: Date;
}

/** CHANNEL_CREATE. */
export interface CallStarted extends CallEventBase {
  readonly type: 'call.started';
}

/** CHANNEL_ANSWER. */
export interface CallAnswered extends CallEventBase {
  readonly type: 'call.answered';
}

/** CHANNEL_BRIDGE. */
export interface CallBridged extends CallEventBase {
  readonly type: 'call.bridged';
}

/** CHANNEL_HANGUP_COMPLETE: carries everything a CDR row needs (D22), so the CDR writer is stateless. */
export interface CallHungUp extends CallEventBase {
  readonly type: 'call.hungup';
  /** `Hangup-Cause`, e.g. `NORMAL_CLEARING`, `USER_BUSY`. */
  readonly cause: string;
  readonly startedAt: Date;
  /** null when the leg was never answered (`Caller-Channel-Answered-Time` = "0"). */
  readonly answeredAt: Date | null;
  readonly endedAt: Date;
  /** `variable_billsec`, >= 0. */
  readonly billsec: number;
}

export type CallEvent = CallStarted | CallAnswered | CallBridged | CallHungUp;

export interface LiveLegs {
  readonly node: string;
  readonly legIds: ReadonlySet<string>;
}

/**
 * The domain side of the ESL Bridge (spec 21 D19-D21). Implemented by WP4; consumed by WP5 (CdrWriter and the
 * `/realtime` gateway).
 *
 * Interface:
 * - `events$` is hot and never errors or completes while the app runs: ESL disconnects, reconnects and dropped
 *   (tenant-less or malformed) events are handled and counted inside the bridge.
 * - At-least-once: after an ESL reconnect the same event can arrive again (e.g. a duplicated
 *   CHANNEL_HANGUP_COMPLETE). Consumers must be idempotent, keyed on `legId` (+ `type`).
 * - Order is per channel as FreeSWITCH emits it on one connection; there is no order across nodes, and events
 *   missed while disconnected are not replayed (Sprint 9 reconciles CDRs).
 * - Subscribers run synchronously in the socket read loop: do slow work (DB writes) asynchronously and never throw.
 */
export abstract class CallEventSource {
  abstract readonly events$: Observable<CallEvent>;
  /** The channels that really exist on a node: on every (re)connect and every minute. Heals lost hangup events. */
  abstract readonly liveLegs$: Observable<LiveLegs>;
}
