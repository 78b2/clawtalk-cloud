/**
 * Double-entry ledger rules (Sprint 9, vault 31). Pure: the database enforces the same invariant at COMMIT
 * (`ledger_assert_journal_balanced`), this module builds the journals and reads balances from entries.
 *
 * Accounts: RECEIVABLE (what the tenant owes), REVENUE (what was earned), CASH (what was collected).
 *   usage line of N : DEBIT RECEIVABLE N, CREDIT REVENUE N
 *   payment of N    : DEBIT CASH N,       CREDIT RECEIVABLE N
 */

export type LedgerAccount = 'RECEIVABLE' | 'REVENUE' | 'CASH';
export type LedgerSide = 'DEBIT' | 'CREDIT';

export interface JournalEntry {
  readonly account: LedgerAccount;
  readonly side: LedgerSide;
  /** Positive integer minor units. */
  readonly amountMinor: bigint;
}

function assertPositiveMinor(amountMinor: bigint, what: string): void {
  if (typeof amountMinor !== 'bigint') throw new TypeError(`${what}: amount must be a bigint count of minor units`);
  if (amountMinor <= 0n) throw new RangeError(`${what}: amount must be positive`);
}

/** A rated usage line. A zero-amount line has no journal at all. */
export function usageJournal(amountMinor: bigint): JournalEntry[] {
  assertPositiveMinor(amountMinor, 'usage');
  return [
    { account: 'RECEIVABLE', side: 'DEBIT', amountMinor },
    { account: 'REVENUE', side: 'CREDIT', amountMinor },
  ];
}

/** A collected payment. Only ever written from a provider's success, never from a request. */
export function paymentJournal(amountMinor: bigint): JournalEntry[] {
  assertPositiveMinor(amountMinor, 'payment');
  return [
    { account: 'CASH', side: 'DEBIT', amountMinor },
    { account: 'RECEIVABLE', side: 'CREDIT', amountMinor },
  ];
}

/** Debits minus credits. A balanced set nets to zero. */
export function netOf(entries: readonly JournalEntry[]): bigint {
  let net = 0n;
  for (const e of entries) net += e.side === 'DEBIT' ? e.amountMinor : -e.amountMinor;
  return net;
}

export function isBalanced(entries: readonly JournalEntry[]): boolean {
  return netOf(entries) === 0n;
}

/** Converts a minor-unit total to a JSON number. Refuses a value a JSON number cannot hold exactly. */
export function minorToNumber(amountMinor: bigint): number {
  const n = Number(amountMinor);
  if (!Number.isSafeInteger(n)) throw new RangeError('amount exceeds the safe integer range of minor units');
  return n;
}

/** Each account in its natural sign: RECEIVABLE and CASH are debit-positive, REVENUE is credit-positive. */
export function accountBalances(entries: readonly JournalEntry[]): Record<LedgerAccount, bigint> {
  const out: Record<LedgerAccount, bigint> = { RECEIVABLE: 0n, REVENUE: 0n, CASH: 0n };
  for (const e of entries) {
    const debitPositive = e.side === 'DEBIT' ? e.amountMinor : -e.amountMinor;
    out[e.account] += e.account === 'REVENUE' ? -debitPositive : debitPositive;
  }
  return out;
}
