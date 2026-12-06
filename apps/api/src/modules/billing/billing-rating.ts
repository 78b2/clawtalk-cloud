import type { CallDirection, RatingStatus } from '@azidtalk/shared-types';

/**
 * Deterministic rating (Sprint 9, vault 31). No model, no heuristics: a longest-prefix lookup and integer arithmetic.
 *
 * Units: a rate is millicents per minute (1 minor unit = 1000 millicents). The charge for `billedSec` seconds is
 * ceil(billedSec * rateMillicentsPerMin / 60000) minor units, computed with BigInt so it never becomes a float.
 */

/** millicents per minute * seconds -> minor units: 60 s per minute, 1000 millicents per minor unit. */
const MILLICENT_SECONDS_PER_MINOR_UNIT = 60n * 1000n;

const E164_DIGITS = /^[1-9][0-9]{6,14}$/;

export interface RateRowInput {
  readonly direction: CallDirection;
  /** Digits only, no plus sign. */
  readonly prefix: string;
  readonly rateMillicentsPerMin: number;
  /** UTC calendar date, `YYYY-MM-DD`. The row applies from this day on. */
  readonly effectiveFrom: string;
}

/** The fields of a `cdrs` row the rating needs. */
export interface RatingCdr {
  readonly leg: 'A' | 'B';
  readonly sipUser: string | null;
  readonly callerNumber: string | null;
  readonly destinationNumber: string | null;
  readonly billsec: number;
  readonly startedAt: Date;
}

export interface RatingPlan {
  readonly incrementSec: number;
}

export interface RatingDecision {
  readonly ratingStatus: RatingStatus;
  readonly direction: CallDirection | null;
  readonly ratedNumber: string | null;
  readonly rateMillicentsPerMin: number | null;
  readonly billedSec: number;
  readonly amountMinor: bigint;
}

function assertNonNegativeInt(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${what} must be a non-negative integer`);
}

/**
 * E.164 digits without the leading plus. Anything else (extensions, national trunk prefixes, free text) is `null`,
 * so an internal call is never priced by accident through a short prefix such as `1`.
 */
export function normalizeRatingNumber(raw: string | null): string | null {
  if (raw === null) return null;
  const digits = raw.startsWith('+') ? raw.slice(1) : raw;
  return E164_DIGITS.test(digits) ? digits : null;
}

/** A SIP User originated the call (outbound) or a PSTN caller arrived (inbound). */
export function directionOf(cdr: Pick<RatingCdr, 'sipUser'>): CallDirection {
  return cdr.sipUser === null ? 'INBOUND' : 'OUTBOUND';
}

/** UTC calendar date of an instant, `YYYY-MM-DD`. */
export function utcDate(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Rounds billable seconds up to the tenant's increment (1, 6 or 60 s). */
export function roundBilledSeconds(billsec: number, incrementSec: number): number {
  assertNonNegativeInt(billsec, 'billsec');
  assertNonNegativeInt(incrementSec, 'incrementSec');
  if (incrementSec === 0) throw new RangeError('incrementSec must be positive');
  return Math.ceil(billsec / incrementSec) * incrementSec;
}

/** ceil(billedSec * rate / 60000) in minor units, exact. */
export function chargeMinor(billedSec: number, rateMillicentsPerMin: number): bigint {
  assertNonNegativeInt(billedSec, 'billedSec');
  assertNonNegativeInt(rateMillicentsPerMin, 'rateMillicentsPerMin');
  const product = BigInt(billedSec) * BigInt(rateMillicentsPerMin);
  return (product + MILLICENT_SECONDS_PER_MINOR_UNIT - 1n) / MILLICENT_SECONDS_PER_MINOR_UNIT;
}

/** Longer prefix first; then the latest effective date; then the higher rate. Total order, so the result never depends on row order. */
function beats(candidate: RateRowInput, current: RateRowInput): boolean {
  if (candidate.prefix.length !== current.prefix.length) return candidate.prefix.length > current.prefix.length;
  if (candidate.effectiveFrom !== current.effectiveFrom) return candidate.effectiveFrom > current.effectiveFrom;
  return candidate.rateMillicentsPerMin > current.rateMillicentsPerMin;
}

/**
 * The row that prices `digits` (normalized, no plus) for `direction` on `asOfDate`: the longest matching prefix among rows
 * in force on that day. `null` when no row matches.
 */
export function selectRate(rows: readonly RateRowInput[], direction: CallDirection, digits: string, asOfDate: string): RateRowInput | null {
  let best: RateRowInput | null = null;
  for (const row of rows) {
    if (row.direction !== direction) continue;
    if (row.effectiveFrom > asOfDate) continue;
    if (!digits.startsWith(row.prefix)) continue;
    if (best === null || beats(row, best)) best = row;
  }
  return best;
}

function notBillable(direction: CallDirection | null): RatingDecision {
  return {
    ratingStatus: 'NOT_BILLABLE',
    direction,
    ratedNumber: null,
    rateMillicentsPerMin: null,
    billedSec: 0,
    amountMinor: 0n,
  };
}

/**
 * Rates one CDR. Only leg A is billable: it is the call's originating channel, and the bridged B-leg is the same call.
 * Inbound calls are priced by the caller's number, outbound calls by the dialed number.
 */
export function rateCdr(cdr: RatingCdr, plan: RatingPlan, rows: readonly RateRowInput[]): RatingDecision {
  if (cdr.leg === 'B') return notBillable(null);
  const direction = directionOf(cdr);
  if (cdr.billsec <= 0) return notBillable(direction);
  const digits = normalizeRatingNumber(direction === 'OUTBOUND' ? cdr.destinationNumber : cdr.callerNumber);
  if (digits === null) return notBillable(direction);

  const billedSec = roundBilledSeconds(cdr.billsec, plan.incrementSec);
  const rate = selectRate(rows, direction, digits, utcDate(cdr.startedAt));
  if (rate === null) {
    return { ratingStatus: 'NO_RATE', direction, ratedNumber: digits, rateMillicentsPerMin: null, billedSec, amountMinor: 0n };
  }
  return {
    ratingStatus: 'RATED',
    direction,
    ratedNumber: digits,
    rateMillicentsPerMin: rate.rateMillicentsPerMin,
    billedSec,
    amountMinor: chargeMinor(billedSec, rate.rateMillicentsPerMin),
  };
}
