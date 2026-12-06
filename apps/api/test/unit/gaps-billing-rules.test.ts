// QA gap tests for the billing rating rules (Sprint 9, vault 31 section 3 and 6). Pure functions, no database.
// Covers rules the existing billing-rating and billing-ledger tests do not reach: the tie-break order, the in-force
// filter for a longer prefix, the UTC day boundary, a missing destination, and the safe-integer money conversion.
import { describe, expect, it } from 'vitest';
import { minorToNumber } from '../../src/modules/billing/billing-ledger.js';
import { rateCdr, selectRate, type RateRowInput, type RatingCdr } from '../../src/modules/billing/billing-rating.js';

const out = (prefix: string, rateMillicentsPerMin: number, effectiveFrom = '2026-01-01'): RateRowInput => ({
  direction: 'OUTBOUND',
  prefix,
  rateMillicentsPerMin,
  effectiveFrom,
});

const outboundCdr = (startedAt: Date, destinationNumber: string | null): RatingCdr => ({
  leg: 'A',
  sipUser: 'tenanta-1001',
  callerNumber: '1001',
  destinationNumber,
  billsec: 60,
  startedAt,
});

describe('gap: rate selection tie-breaks and the in-force rule (vault 31 section 3)', () => {
  it('two rows with the same prefix and the same effective date: the higher rate wins, whatever the row order', () => {
    const low = out('44', 900);
    const high = out('44', 1100);
    expect(selectRate([low, high], 'OUTBOUND', '442071234567', '2026-06-01')?.rateMillicentsPerMin).toBe(1100);
    expect(selectRate([high, low], 'OUTBOUND', '442071234567', '2026-06-01')?.rateMillicentsPerMin).toBe(1100);
  });

  it('a longer prefix that is not in force yet does not beat the shorter prefix that is in force on the call date', () => {
    const rows = [out('44', 900, '2026-01-01'), out('4420', 1200, '2026-09-01')];
    expect(selectRate(rows, 'OUTBOUND', '442071234567', '2026-08-01')?.rateMillicentsPerMin).toBe(900);
    expect(selectRate(rows, 'OUTBOUND', '442071234567', '2026-09-01')?.rateMillicentsPerMin).toBe(1200);
  });

  it('the effective date is the UTC calendar day of the call start: 23:59:59.999Z is still the old rate, 00:00Z the new one', () => {
    const plan = { incrementSec: 1 };
    const rows = [out('44', 1000, '2026-01-01'), out('44', 2000, '2026-07-01')];
    const rateAt = (iso: string) => rateCdr(outboundCdr(new Date(iso), '+442071234567'), plan, rows).rateMillicentsPerMin;
    expect(rateAt('2026-06-30T23:59:59.999Z')).toBe(1000);
    expect(rateAt('2026-07-01T00:00:00.000Z')).toBe(2000);
  });
});

describe('gap: rating edge input (vault 31 section 3)', () => {
  it('an outbound A-leg with no destination number is never priced, even when a rate exists for another prefix', () => {
    const decision = rateCdr(outboundCdr(new Date('2026-06-01T10:00:00Z'), null), { incrementSec: 1 }, [out('1', 1000)]);
    expect(decision).toMatchObject({ ratingStatus: 'NOT_BILLABLE', amountMinor: 0n, rateMillicentsPerMin: null });
  });
});

describe('gap: money leaves the API as a safe integer (vault 31 section 6)', () => {
  it('accepts the largest safe integer and refuses the first value beyond it, in both signs', () => {
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    expect(minorToNumber(max)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => minorToNumber(max + 1n)).toThrow(RangeError);
    expect(() => minorToNumber(-(max + 1n))).toThrow(RangeError);
  });
});
