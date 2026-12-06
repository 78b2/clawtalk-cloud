// Sprint 9 task 9.2 (vault 31): deterministic longest-prefix rating, effective dating, billable-second rounding,
// integer-only money. Pure functions, no database.
import { describe, expect, it } from 'vitest';
import {
  chargeMinor,
  normalizeRatingNumber,
  rateCdr,
  roundBilledSeconds,
  selectRate,
  type RateRowInput,
  type RatingCdr,
} from '../../src/modules/billing/billing-rating.js';

const out = (prefix: string, rateMillicentsPerMin: number, effectiveFrom = '2026-01-01'): RateRowInput => ({
  direction: 'OUTBOUND',
  prefix,
  rateMillicentsPerMin,
  effectiveFrom,
});
const inn = (prefix: string, rateMillicentsPerMin: number, effectiveFrom = '2026-01-01'): RateRowInput => ({
  direction: 'INBOUND',
  prefix,
  rateMillicentsPerMin,
  effectiveFrom,
});

const T0 = new Date('2026-11-15T10:00:00Z');

describe('selectRate: longest prefix wins over overlapping prefixes', () => {
  const rows = [out('1', 1000), out('1415', 3000), out('14155', 2500), out('141555', 2200)];

  it('picks the longest matching prefix at every nesting level', () => {
    expect(selectRate(rows, 'OUTBOUND', '14155550100', '2026-06-01')?.prefix).toBe('141555');
    expect(selectRate(rows, 'OUTBOUND', '14155123456', '2026-06-01')?.prefix).toBe('14155');
    expect(selectRate(rows, 'OUTBOUND', '14151234567', '2026-06-01')?.prefix).toBe('1415');
    expect(selectRate(rows, 'OUTBOUND', '12025550100', '2026-06-01')?.prefix).toBe('1');
  });

  it('returns null when no prefix matches', () => {
    expect(selectRate(rows, 'OUTBOUND', '442071234567', '2026-06-01')).toBeNull();
  });

  it('is independent of the row order (deterministic)', () => {
    const reversed = [...rows].reverse();
    const rotated = [rows[2]!, rows[3]!, rows[0]!, rows[1]!];
    for (const order of [rows, reversed, rotated]) {
      expect(selectRate(order, 'OUTBOUND', '14155550100', '2026-06-01')?.prefix).toBe('141555');
    }
  });

  it('ignores rows of the other direction', () => {
    expect(selectRate([inn('44', 500)], 'OUTBOUND', '442071234567', '2026-06-01')).toBeNull();
    expect(selectRate([inn('44', 500)], 'INBOUND', '442071234567', '2026-06-01')?.rateMillicentsPerMin).toBe(500);
  });
});

describe('selectRate: effective dating', () => {
  const rows = [out('44', 1000, '2026-01-01'), out('44', 1500, '2026-07-01')];

  it('uses the row in force on the call date and not a later one', () => {
    expect(selectRate(rows, 'OUTBOUND', '442071234567', '2025-12-31')).toBeNull();
    expect(selectRate(rows, 'OUTBOUND', '442071234567', '2026-06-30')?.rateMillicentsPerMin).toBe(1000);
    expect(selectRate(rows, 'OUTBOUND', '442071234567', '2026-07-01')?.rateMillicentsPerMin).toBe(1500);
    expect(selectRate(rows, 'OUTBOUND', '442071234567', '2030-01-01')?.rateMillicentsPerMin).toBe(1500);
  });

  it('a longer prefix beats a newer row on a shorter prefix', () => {
    const mixed = [out('44', 900, '2026-01-01'), out('4420', 1200, '2026-01-01'), out('44', 800, '2026-07-01')];
    const hit = selectRate(mixed, 'OUTBOUND', '442071234567', '2026-08-01');
    expect(hit?.prefix).toBe('4420');
    expect(hit?.rateMillicentsPerMin).toBe(1200);
  });
});

describe('roundBilledSeconds: rounded up to the tenant increment', () => {
  it.each([
    [1, 0, 0],
    [1, 47, 47],
    [6, 0, 0],
    [6, 1, 6],
    [6, 6, 6],
    [6, 7, 12],
    [6, 47, 48],
    [60, 1, 60],
    [60, 60, 60],
    [60, 61, 120],
    [60, 47, 60],
  ])('increment %i, billsec %i -> %i', (increment, billsec, billed) => {
    expect(roundBilledSeconds(billsec, increment)).toBe(billed);
  });
});

describe('chargeMinor: integer minor units, rounded up, never a float', () => {
  // rate is in millicents per minute; 1 minor unit = 1000 millicents, so amount = ceil(billed * rate / 60000).
  it.each([
    [47, 3600, 3n], // 47 s at 3.6 cents/min = 2.82 cents -> 3 (the vault 15 example)
    [60, 1200, 2n], // exactly 1.2 cents -> 2
    [60, 6000, 6n], // exact whole cents stay exact
    [1, 1, 1n], // any positive usage costs at least one minor unit when rounded up
    [6, 1000, 1n], // 0.1 cent -> 1
    [3600, 1000, 60n], // an hour at 1 cent/min
    [0, 5000, 0n],
    [120, 0, 0n], // a free destination
  ])('billed %i s at %i millicents/min -> %i minor units', (billed, rate, amount) => {
    const got = chargeMinor(billed, rate);
    expect(typeof got).toBe('bigint');
    expect(got).toBe(amount);
  });
});

describe('normalizeRatingNumber', () => {
  it('accepts E.164 digits with or without the leading plus', () => {
    expect(normalizeRatingNumber('+442071234567')).toBe('442071234567');
    expect(normalizeRatingNumber('442071234567')).toBe('442071234567');
  });

  it.each([
    [null],
    [''],
    ['1002'], // an extension: too short to be a PSTN number
    ['0044207123456'], // national trunk prefix is not E.164
    ['+4420712345678901'], // 16 digits
    ['+44 20 7123'], // not digits only
    ['abc'],
  ])('rejects %p', (raw) => {
    expect(normalizeRatingNumber(raw)).toBeNull();
  });
});

describe('rateCdr: one decision per CDR', () => {
  const outbound = (over: Partial<RatingCdr> = {}): RatingCdr => ({
    leg: 'A',
    sipUser: 'tenanta-1001',
    callerNumber: '1001',
    destinationNumber: '+442071234567',
    billsec: 47,
    startedAt: T0,
    ...over,
  });
  const inbound = (over: Partial<RatingCdr> = {}): RatingCdr => ({
    leg: 'A',
    sipUser: null,
    callerNumber: '+33123456789',
    destinationNumber: '+14155550100',
    billsec: 60,
    startedAt: T0,
    ...over,
  });

  it('rates an outbound A-leg by the destination, billed to the increment', () => {
    const d = rateCdr(outbound(), { incrementSec: 6 }, [out('44', 3600, '2026-01-01')]);
    expect(d).toEqual({
      ratingStatus: 'RATED',
      direction: 'OUTBOUND',
      ratedNumber: '442071234567',
      rateMillicentsPerMin: 3600,
      billedSec: 48,
      amountMinor: 3n,
    });
  });

  it('rates an inbound A-leg (PSTN caller, no SIP user) by the caller number', () => {
    const d = rateCdr(inbound(), { incrementSec: 1 }, [inn('33', 1200), out('1', 999)]);
    expect(d.ratingStatus).toBe('RATED');
    expect(d.direction).toBe('INBOUND');
    expect(d.ratedNumber).toBe('33123456789');
    expect(d.amountMinor).toBe(2n);
  });

  it('never charges a B-leg (the bridged second channel); the A-leg carries the call', () => {
    const d = rateCdr(outbound({ leg: 'B' }), { incrementSec: 1 }, [out('44', 3600)]);
    expect(d).toEqual({
      ratingStatus: 'NOT_BILLABLE',
      direction: null,
      ratedNumber: null,
      rateMillicentsPerMin: null,
      billedSec: 0,
      amountMinor: 0n,
    });
  });

  it('does not charge an unanswered call (billsec 0)', () => {
    const d = rateCdr(outbound({ billsec: 0 }), { incrementSec: 6 }, [out('44', 3600)]);
    expect(d.ratingStatus).toBe('NOT_BILLABLE');
    expect(d.amountMinor).toBe(0n);
  });

  it('does not charge an internal extension-to-extension call', () => {
    const d = rateCdr(outbound({ destinationNumber: '1002' }), { incrementSec: 1 }, [out('1', 999)]);
    expect(d.ratingStatus).toBe('NOT_BILLABLE');
    expect(d.amountMinor).toBe(0n);
  });

  it('flags a billable call with no matching rate as NO_RATE and charges nothing', () => {
    const d = rateCdr(outbound({ destinationNumber: '+81312345678' }), { incrementSec: 1 }, [out('44', 3600)]);
    expect(d).toEqual({
      ratingStatus: 'NO_RATE',
      direction: 'OUTBOUND',
      ratedNumber: '81312345678',
      rateMillicentsPerMin: null,
      billedSec: 47,
      amountMinor: 0n,
    });
  });
});
