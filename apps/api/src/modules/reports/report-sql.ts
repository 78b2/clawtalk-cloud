import { z } from 'zod';
import { CDRS_TABLE } from '../outbox/clickhouse.js';
import type { ReportGranularity } from './report-range.js';

/**
 * The report queries. Every value is a typed parameter: `{tenant_id:UUID}`, `{from:DateTime64(3)}`, `{to:DateTime64(3)}`.
 * The only text that varies is the bucket expression, and it is picked from this fixed map, never from input.
 *
 * Common rules:
 * - `FROM cdrs FINAL`: one row per CDR, even before the background merge has removed a re-delivered duplicate.
 * - `tenant_id = {tenant_id}` is the first condition of every query. The tenant comes from the verified token.
 * - Volume and peak hours count A legs only (one per call). Agents count every leg that has a SIP user.
 * - Times are UTC (spec 24 §7: per-tenant time zones are a later decision).
 */
const BUCKET_EXPR: Record<ReportGranularity, string> = {
  day: 'toDate(started_at)',
  week: 'toMonday(toDate(started_at))',
  month: 'toStartOfMonth(toDate(started_at))',
};

const RANGE_WHERE = `tenant_id = {tenant_id:UUID}
  AND started_at >= {from:DateTime64(3, 'UTC')}
  AND started_at < {to:DateTime64(3, 'UTC')}`;

export function buildVolumeSql(granularity: ReportGranularity): string {
  return `SELECT ${BUCKET_EXPR[granularity]} AS bucket,
       count() AS calls,
       countIf(disposition = 'ANSWERED') AS answered,
       sum(billsec) AS talk_sec
  FROM ${CDRS_TABLE} FINAL
 WHERE ${RANGE_WHERE} AND leg = 'A'
 GROUP BY bucket
 ORDER BY bucket
 FORMAT JSONEachRow`;
}

export const AGENTS_SQL = `SELECT user_id,
       count() AS legs,
       countIf(disposition = 'ANSWERED') AS answered,
       sumIf(billsec, disposition = 'ANSWERED') AS talk_sec
  FROM ${CDRS_TABLE} FINAL
 WHERE ${RANGE_WHERE} AND user_id IS NOT NULL
 GROUP BY user_id
 ORDER BY answered DESC, legs DESC, user_id ASC
 FORMAT JSONEachRow`;

export const PEAK_HOURS_SQL = `SELECT toHour(started_at) AS hour,
       count() AS calls,
       countIf(disposition = 'ANSWERED') AS answered
  FROM ${CDRS_TABLE} FINAL
 WHERE ${RANGE_WHERE} AND leg = 'A'
 GROUP BY hour
 ORDER BY hour
 FORMAT JSONEachRow`;

// ClickHouse writes UInt64 as a JSON string by default, so counts are coerced to numbers here.
const count = z.coerce.number().int().min(0);

export const volumeRowSchema = z.object({
  bucket: z.string(),
  calls: count,
  answered: count,
  talk_sec: count,
});

export const agentRowSchema = z.object({
  user_id: z.uuid(),
  legs: count,
  answered: count,
  talk_sec: count,
});

export const peakHourRowSchema = z.object({
  hour: count,
  calls: count,
  answered: count,
});
