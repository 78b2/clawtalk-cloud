/**
 * Historical reports (Sprint 7, task 7.8), served by `apps/api` from ClickHouse. Supervisor and above.
 * All days and hours are UTC. `from` and `to` are inclusive `YYYY-MM-DD` dates, at most 366 days apart.
 */
export type ReportGranularity = 'day' | 'week' | 'month';

/** One bucket of call volume. Counts are calls (one per A leg). `bucket` is the first UTC day of the bucket. */
export interface VolumeBucket {
  /** `YYYY-MM-DD`: the day, the Monday of the week, or the first of the month. */
  bucket: string;
  calls: number;
  answered: number;
  unanswered: number;
  /** Total billed seconds of the calls in the bucket. */
  talkSec: number;
}

/** `GET /reports/volume`. Every bucket in the range is present; a quiet bucket has zeros. */
export interface VolumeReportResponse {
  granularity: ReportGranularity;
  from: string;
  to: string;
  timezone: 'UTC';
  buckets: VolumeBucket[];
}

/** One agent. `legs` counts every CDR leg that carries the agent's user id; `answered` and `talkSec` use answered legs. */
export interface AgentPerformanceRow {
  userId: string;
  legs: number;
  answered: number;
  talkSec: number;
}

/** `GET /reports/agents`. Ordered by answered legs, most first. */
export interface AgentReportResponse {
  from: string;
  to: string;
  timezone: 'UTC';
  agents: AgentPerformanceRow[];
}

/** One hour of the day (0-23, UTC). */
export interface PeakHourRow {
  hour: number;
  calls: number;
  answered: number;
}

/** `GET /reports/peak-hours`. Always 24 rows, so a chart never has gaps. */
export interface PeakHoursReportResponse {
  from: string;
  to: string;
  timezone: 'UTC';
  hours: PeakHourRow[];
}
