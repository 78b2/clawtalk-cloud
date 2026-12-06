// Sprint 9 task 9.4 (vault 31): double-entry ledger invariants and the spend-cap rule. Pure functions, no database.
// The random usage sets use a seeded PRNG so a failure is reproducible.
import { describe, expect, it } from 'vitest';
import { accountBalances, isBalanced, netOf, paymentJournal, usageJournal, type JournalEntry } from '../../src/modules/billing/billing-ledger.js';
import { isOutboundBlocked } from '../../src/modules/billing/spend-cap.js';

/** mulberry32: small, deterministic PRNG. Test-only. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('usageJournal / paymentJournal: balanced pairs', () => {
  it('a usage line debits the tenant receivable and credits revenue by the same amount', () => {
    const j = usageJournal(1234n);
    expect(j).toEqual([
      { account: 'RECEIVABLE', side: 'DEBIT', amountMinor: 1234n },
      { account: 'REVENUE', side: 'CREDIT', amountMinor: 1234n },
    ]);
    expect(isBalanced(j)).toBe(true);
  });

  it('a payment debits cash and credits the receivable', () => {
    const j = paymentJournal(500n);
    expect(j).toEqual([
      { account: 'CASH', side: 'DEBIT', amountMinor: 500n },
      { account: 'RECEIVABLE', side: 'CREDIT', amountMinor: 500n },
    ]);
    expect(isBalanced(j)).toBe(true);
  });

  it('refuses zero, negative and non-integer-typed amounts (a zero line has no journal at all)', () => {
    expect(() => usageJournal(0n)).toThrow(RangeError);
    expect(() => usageJournal(-1n)).toThrow(RangeError);
    expect(() => paymentJournal(0n)).toThrow(RangeError);
    expect(() => usageJournal(1.5 as unknown as bigint)).toThrow(TypeError);
  });

  it('an unbalanced set is detected', () => {
    const bad: JournalEntry[] = [{ account: 'RECEIVABLE', side: 'DEBIT', amountMinor: 10n }];
    expect(isBalanced(bad)).toBe(false);
    expect(netOf(bad)).toBe(10n);
  });
});

describe('accountBalances: balances are computed from entries', () => {
  it('uses the natural sign of each account', () => {
    const entries = [...usageJournal(700n), ...usageJournal(300n), ...paymentJournal(400n)];
    expect(accountBalances(entries)).toEqual({ RECEIVABLE: 600n, REVENUE: 1000n, CASH: 400n });
  });
});

describe('random usage sets: the ledger always balances', () => {
  for (const seed of [1, 7, 42, 1337, 99991]) {
    it(`seed ${seed}: every journal balances, the books net to zero, balances equal the sums`, () => {
      const rnd = prng(seed);
      const amounts: bigint[] = [];
      const entries: JournalEntry[] = [];
      const lines = 50 + Math.floor(rnd() * 250);
      for (let i = 0; i < lines; i++) {
        // About a third of the lines are unanswered or unrated (0): they produce no journal.
        const amount = rnd() < 0.33 ? 0n : BigInt(1 + Math.floor(rnd() * 5_000_000));
        if (amount === 0n) continue;
        amounts.push(amount);
        const j = usageJournal(amount);
        expect(isBalanced(j)).toBe(true);
        entries.push(...j);
      }
      const usageTotal = amounts.reduce((s, a) => s + a, 0n);
      expect(netOf(entries)).toBe(0n);
      expect(accountBalances(entries)).toEqual({ RECEIVABLE: usageTotal, REVENUE: usageTotal, CASH: 0n });

      // Random partial payments (never more than is owed): the receivable falls by exactly what was paid.
      let paid = 0n;
      const payments = Math.floor(rnd() * 10);
      for (let p = 0; p < payments; p++) {
        const owed = usageTotal - paid;
        if (owed <= 0n) break;
        const pay = BigInt(1 + Math.floor(rnd() * Number(owed)));
        paid += pay;
        entries.push(...paymentJournal(pay));
      }
      expect(netOf(entries)).toBe(0n);
      expect(accountBalances(entries)).toEqual({ RECEIVABLE: usageTotal - paid, REVENUE: usageTotal, CASH: paid });
    });
  }
});

describe('isOutboundBlocked: the spend cap', () => {
  it('no cap set: never blocked, whatever is owed', () => {
    expect(isOutboundBlocked(null, 0n)).toBe(false);
    expect(isOutboundBlocked(null, 999_999_999n)).toBe(false);
  });

  it('blocked once the amount owed reaches the cap (inclusive)', () => {
    expect(isOutboundBlocked(10_000n, 9_999n)).toBe(false);
    expect(isOutboundBlocked(10_000n, 10_000n)).toBe(true);
    expect(isOutboundBlocked(10_000n, 10_001n)).toBe(true);
  });

  it('a zero cap blocks outbound from the start', () => {
    expect(isOutboundBlocked(0n, 0n)).toBe(true);
  });
});
