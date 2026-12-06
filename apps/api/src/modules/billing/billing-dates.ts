/** UTC calendar-date helpers for billing periods. Dates are `YYYY-MM-DD` strings; instants are `Date`. */

export const MAX_USAGE_RANGE_DAYS = 366;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date in the `YYYY-MM-DD` form (rejects 2026-02-30). */
export function isIsoDate(value: string): boolean {
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/** 00:00:00 UTC of a `YYYY-MM-DD` date. */
export function utcStartOfDay(isoDate: string): Date {
  return new Date(`${isoDate}T00:00:00.000Z`);
}

/** The date `days` after `isoDate`, `YYYY-MM-DD`. */
export function addUtcDays(isoDate: string, days: number): string {
  const d = utcStartOfDay(isoDate);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Number of days from `from` to `to`, both inclusive. */
export function inclusiveDays(from: string, to: string): number {
  return Math.round((utcStartOfDay(to).getTime() - utcStartOfDay(from).getTime()) / 86_400_000) + 1;
}
