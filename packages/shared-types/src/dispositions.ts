/**
 * Sprint 8 (tasks 8.6-8.8): call dispositions, callbacks and campaign analytics. Runtime constants and types only.
 * The closed code list is the PostgreSQL enum `DispositionCode` (migration 20261204130000_sprint8_dispositions).
 */

/** Closed list. Anything else is refused: the agent must pick one of these before the next call (task 8.6). */
export const DISPOSITION_CODES = ['SALE', 'INTERESTED', 'CALLBACK', 'NOT_INTERESTED', 'DNC', 'NO_ANSWER'] as const;

export type DispositionCode = (typeof DISPOSITION_CODES)[number];

export interface RecordDispositionRequest {
  /** FreeSWITCH channel UUID of the dialed call. One disposition per call. */
  callUuid: string;
  campaignId: string;
  contactId: string;
  disposition: DispositionCode;
  /**
   * Required for CALLBACK and refused otherwise. A local wall-clock time `YYYY-MM-DDTHH:mm` (or with `:ss`) in the
   * tenant time zone, at most 30 calendar days ahead and strictly in the future (task 8.7).
   */
  callbackAt?: string;
}

export interface DispositionRecord {
  id: string;
  callUuid: string;
  campaignId: string;
  contactId: string;
  agentUserId: string | null;
  disposition: DispositionCode;
  /** UTC instant of the callback (ISO 8601), null unless the disposition is CALLBACK. */
  callbackAt: string | null;
  createdAt: string;
}

export type DispositionCounts = Record<DispositionCode, number>;

export interface CampaignAgentAnalytics {
  agentUserId: string | null;
  agentName: string | null;
  calls: number;
  dispositions: DispositionCounts;
}

/** Task 8.8, computed from PostgreSQL in the first version. Rates are percentages to one decimal, null when no base. */
export interface CampaignAnalytics {
  campaignId: string;
  /** Distinct contacts with at least one disposed call. */
  contactsAttempted: number;
  /** Distinct attempted contacts with at least one connected call (any disposition except NO_ANSWER). */
  contactsReached: number;
  contactRatePct: number | null;
  callsPlaced: number;
  callsConnected: number;
  connectionRatePct: number | null;
  dispositions: DispositionCounts;
  agents: CampaignAgentAnalytics[];
}
