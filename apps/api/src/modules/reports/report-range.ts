import { z } from 'zod';

export const REPORT_GRANULARITIES = ['day', 'week', 'month'] as const;
export type ReportGranularity = (typeof REPORT_GRANULARITIES)[number];

/** Longest range one report may cover. Bounds the ClickHouse scan and the number of buckets. */
export const MAX_REPORT_DAYS = 366;

const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` that is a real calendar date. Reports are in UTC days (spec 24 §7). */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function dateField() {
  return z.string().refine(isCalendarDate, { error: 'must be a YYYY-MM-DD date' });
}

/** Adds `days` to a `YYYY-MM-DD` date (UTC). */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Monday of the ISO week that holds `date` (UTC). */
export function mondayOf(date: string): string {
  const dow = new Date(`${date}T00:00:00.000Z`).getUTCDay(); // 0 = Sunday
  return addDays(date, -((dow + 6) % 7));
}

/** The first day of the month that holds `date`. */
export function firstOfMonth(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

/** Inclusive day count of a range (`from` and `to` both count). */
export function rangeDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / DAY_MS) + 1;
}

/** Validates `from` and `to` together: real dates, from <= to, at most MAX_REPORT_DAYS. */
export function checkRange(v: { from: string; to: string }, ctx: { addIssue(issue: { code: 'custom'; message: string; path: string[] }): void }): void {
  if (v.from > v.to) ctx.addIssue({ code: 'custom', message: 'from must not be after to', path: ['from'] });
  else if (rangeDays(v.from, v.to) > MAX_REPORT_DAYS) {
    ctx.addIssue({ code: 'custom', message: `range must be at most ${MAX_REPORT_DAYS} days`, path: ['to'] });
  }
}

/** Query schema for a range report: `from` and `to` are inclusive UTC days. */
export function rangeQuerySchema() {
  return z
    .object({ from: dateField(), to: dateField() })
    .superRefine((v, ctx) => checkRange(v, ctx));
}

export function volumeQuerySchema() {
  return z
    .object({
      granularity: z.enum(REPORT_GRANULARITIES).default('day'),
      from: dateField(),
      to: dateField(),
    })
    .superRefine((v, ctx) => checkRange(v, ctx));
}

/** Every bucket key between `from` and `to` (inclusive), in order, for a granularity. Keys are `YYYY-MM-DD`. */
export function enumerateBuckets(granularity: ReportGranularity, from: string, to: string): string[] {
  const start = granularity === 'day' ? from : granularity === 'week' ? mondayOf(from) : firstOfMonth(from);
  const keys: string[] = [];
  let cur = start;
  while (cur <= to) {
    keys.push(cur);
    if (granularity === 'day') cur = addDays(cur, 1);
    else if (granularity === 'week') cur = addDays(cur, 7);
    else cur = nextMonth(cur);
  }
  return keys;
}

function nextMonth(firstDay: string): string {
  const y = Number(firstDay.slice(0, 4));
  const m = Number(firstDay.slice(5, 7));
  const next = m === 12 ? [y + 1, 1] : [y, m + 1];
  return `${next[0]}-${String(next[1]).padStart(2, '0')}-01`;
}

/** Start of the range as a DateTime64(3) parameter value (UTC, inclusive). */
export function rangeStartParam(date: string): string {
  return `${date} 00:00:00.000`;
}

/** End of the range as a DateTime64(3) parameter value (UTC, exclusive: the day after `to`). */
export function rangeEndExclusiveParam(to: string): string {
  return `${addDays(to, 1)} 00:00:00.000`;
}
