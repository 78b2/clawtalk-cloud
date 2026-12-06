/** Live queue numbers for supervisors (Sprint 7, task 7.2). Computed by apps/api from the last 24 h, per UTC day. */
export interface WallboardMetrics {
  /** Calls ringing in a ring group right now. */
  readonly waitingNow: number;
  /** Age of the longest-waiting call, seconds. */
  readonly oldestWaitSec: number;
  readonly offeredToday: number;
  readonly answeredToday: number;
  readonly abandonedToday: number;
  readonly unansweredToday: number;
  /** Average wait of answered calls, seconds. Null before the first answer. */
  readonly avgWaitSec: number | null;
  /** Share of offered calls answered within the group's goal, 0-100. Null before the first offered call. */
  readonly slaPct: number | null;
  /** Share of offered calls the caller gave up on, 0-100. */
  readonly abandonRatePct: number | null;
}
