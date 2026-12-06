/**
 * Billing engine contracts (Sprint 9, vault 31). Money is always an integer count of minor units (cents).
 * Per-minute rates are integer millicents per minute (1 minor unit = 1000 millicents). No floats cross the wire.
 */

export const CALL_DIRECTIONS = ['INBOUND', 'OUTBOUND'] as const;
export type CallDirection = (typeof CALL_DIRECTIONS)[number];

/** RATED: charged at a matched prefix. NO_RATE: billable but no rate row matches. NOT_BILLABLE: nothing to charge. */
export const RATING_STATUSES = ['RATED', 'NO_RATE', 'NOT_BILLABLE'] as const;
export type RatingStatus = (typeof RATING_STATUSES)[number];

/** Billing increments a tenant may choose, in seconds. */
export const BILLING_INCREMENTS = [1, 6, 60] as const;
export type BillingIncrement = (typeof BILLING_INCREMENTS)[number];

/** GET /billing/balance (ADMIN+). `owedMinor` is the receivable: usage charged minus payments collected. */
export interface BillingBalanceResponse {
  /** Null when the tenant has no rate plan yet. */
  readonly currency: string | null;
  readonly owedMinor: number;
  readonly paidMinor: number;
  readonly revenueMinor: number;
  /** Null when no spend cap is set. */
  readonly spendCapMinor: number | null;
  /** False when a spend cap is set and the balance owed has reached it: new OUTBOUND calls are refused. */
  readonly outboundAllowed: boolean;
}

export interface UsageLineRecord {
  readonly id: string;
  readonly cdrId: string;
  readonly direction: CallDirection | null;
  readonly ratingStatus: RatingStatus;
  readonly startedAt: string;
  readonly billsec: number;
  readonly billedSec: number;
  readonly rateMillicentsPerMin: number | null;
  readonly amountMinor: number;
}

/** GET /billing/usage?from=YYYY-MM-DD&to=YYYY-MM-DD (ADMIN+). `from` and `to` are inclusive UTC dates. */
export interface BillingUsageResponse {
  readonly from: string;
  readonly to: string;
  readonly currency: string | null;
  readonly totalMinor: number;
  /** Number of usage lines in the range (all of them, not only the listed page). */
  readonly count: number;
  /** Oldest-first page of at most `limit` lines (query `limit`, default 100, max 500). Totals cover the whole range. */
  readonly lines: readonly UsageLineRecord[];
}

/** GET /billing/invoices (ADMIN+). Immutable once issued. */
export interface InvoiceRecord {
  readonly id: string;
  readonly number: string;
  readonly currency: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly totalMinor: number;
  readonly lineCount: number;
  readonly issuedAt: string;
}

/** Body of POST /billing/invoices/issue (ADMIN+, Sprint 12). `from` and `to` are inclusive UTC dates, at most 366 days apart. */
export interface IssueInvoiceRequest {
  readonly from: string;
  readonly to: string;
}

/**
 * Answer of POST /billing/invoices/issue (200). The endpoint rates the tenant's pending CDRs first, then issues one invoice
 * for the period. `invoice` is `null` when the tenant has no rate plan or no uninvoiced billable usage in the period. A
 * repeated call for the same period issues nothing new, because each usage line is invoiced once.
 */
export interface IssueInvoiceResponse {
  readonly invoice: InvoiceRecord | null;
}
