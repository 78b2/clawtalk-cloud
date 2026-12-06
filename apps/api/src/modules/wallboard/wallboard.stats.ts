import type { WallboardMetrics } from '@azidtalk/shared-types';

/**
 * Sprint 7 (7.2, 7.4): how one queued call is counted. Pure, so the rules are tested without Redis or FreeSWITCH.
 *
 * - Every call sent to a ring group is OFFERED.
 * - Answered within the group's goal (`slaSeconds`) counts toward the service level.
 * - Abandoned = the caller hung up before anyone answered.
 * - Unanswered = nobody answered and the caller stayed (the call then goes to voicemail or the next step).
 */
export type QueueOutcome = 'answered_in_sla' | 'answered_late' | 'abandoned' | 'unanswered';

export interface QueueCall {
  /** Milliseconds from entering the queue to being answered; null when nobody answered. */
  readonly waitMs: number | null;
  readonly slaSeconds: number;
  readonly callerGone: boolean;
}

export function classifyQueueCall(call: QueueCall): QueueOutcome {
  if (call.waitMs !== null) {
    return call.waitMs <= call.slaSeconds * 1000 ? 'answered_in_sla' : 'answered_late';
  }
  return call.callerGone ? 'abandoned' : 'unanswered';
}

/** The UTC day a counter belongs to, as `YYYYMMDD`. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10).replaceAll('-', '');
}

/** Builds the wallboard numbers from raw counters. Division by zero is reported as null, never as 0. */
export function summarize(input: {
  now: number;
  waiting: ReadonlyArray<number>;
  counters: Readonly<Record<string, string | undefined>>;
}): WallboardMetrics {
  const n = (k: string) => Math.max(0, Math.trunc(Number(input.counters[k] ?? 0)) || 0);
  const offered = n('offered');
  const answered = n('answered_in_sla') + n('answered_late');
  const waitSum = n('wait_ms_sum');
  const oldest = input.waiting.length > 0 ? Math.min(...input.waiting) : null;
  return {
    waitingNow: input.waiting.length,
    oldestWaitSec: oldest === null ? 0 : Math.max(0, Math.round((input.now - oldest) / 1000)),
    offeredToday: offered,
    answeredToday: answered,
    abandonedToday: n('abandoned'),
    unansweredToday: n('unanswered'),
    avgWaitSec: answered === 0 ? null : Math.round(waitSum / answered / 100) / 10,
    slaPct: offered === 0 ? null : Math.round((n('answered_in_sla') / offered) * 1000) / 10,
    abandonRatePct: offered === 0 ? null : Math.round((n('abandoned') / offered) * 1000) / 10,
  };
}
