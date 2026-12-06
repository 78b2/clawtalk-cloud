/**
 * Power dialer campaigns, contact-list upload and Do-Not-Call contracts (Sprint 8: tasks 8.1, 8.2, 8.9).
 * Types and constants only: no runtime dependencies, safe to import from the browser and from Node.
 */

export const CampaignStatus = {
  DRAFT: 'DRAFT',
  RUNNING: 'RUNNING',
  PAUSED: 'PAUSED',
  DONE: 'DONE',
} as const;

export type CampaignStatus = (typeof CampaignStatus)[keyof typeof CampaignStatus];

/**
 * The closed voicemail-drop prompt list. Every value is inside the FreeSWITCH audio alphabet of
 * `apps/api/src/modules/routing/flow-validation.ts` (tone streams and MOH only; no `${api()}` expansion).
 */
export const CAMPAIGN_VOICEMAIL_PROMPTS = [
  { value: 'tone_stream://%(500,0,800);loops=1', label: 'Single beep' },
  { value: 'tone_stream://%(500,0,800);loops=2', label: 'Double beep' },
  { value: 'local_stream://moh', label: 'Music on hold' },
] as const;

/** Pause between two calls of one campaign, in seconds (task 8.4). */
export const CAMPAIGN_PAUSE_SECONDS = { min: 3, max: 30, default: 5 } as const;

/** Contact-list upload limits (task 8.2). Excel (.xlsx) is out of scope for now. */
export const CONTACT_IMPORT_MAX_ROWS = 50_000;
export const CONTACT_IMPORT_MAX_BYTES = 2 * 1024 * 1024;

export interface CampaignRecord {
  readonly id: string;
  readonly name: string;
  readonly status: CampaignStatus;
  /** The tenant's own enabled DID used as caller ID. `null` only after that DID row was removed. */
  readonly callerNumber: string | null;
  readonly voicemailAudio: string;
  readonly pauseSeconds: number;
  readonly ringGroupId: string | null;
  readonly ringGroupName: string | null;
  readonly contactCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateCampaignRequest {
  readonly name: string;
  /** Must equal an enabled `did_numbers.number` of the caller's tenant. */
  readonly callerNumber: string;
  /** One of `CAMPAIGN_VOICEMAIL_PROMPTS`, or another value in the same audio alphabet. */
  readonly voicemailAudio: string;
  readonly pauseSeconds?: number;
  /** A ring group of the caller's tenant: the agent group the campaign rings. */
  readonly ringGroupId: string;
}

export interface UpdateCampaignRequest {
  readonly name?: string;
  readonly callerNumber?: string;
  readonly voicemailAudio?: string;
  readonly pauseSeconds?: number;
  readonly ringGroupId?: string;
  readonly status?: CampaignStatus;
}

/** Column mapping for a contact-list upload: CSV header names, matched case-insensitively. */
export interface ContactImportMapping {
  readonly phone: string;
  readonly firstName?: string;
  readonly lastName?: string;
  /** custom field key (`[a-z][a-z0-9_]{0,39}`) -> CSV header name */
  readonly custom?: Readonly<Record<string, string>>;
}

/** Why one CSV data row was not imported. The row number counts data rows from 1 (the header is not a row). */
export type ContactRowReason = 'missing_phone' | 'invalid_phone' | 'duplicate_in_list' | 'field_too_long' | 'dnc_listed';

export interface ContactImportRowError {
  readonly row: number;
  readonly reason: ContactRowReason;
}

/**
 * Result of one upload. Invariant: `total === accepted + rejected + alreadyInCampaign`.
 * `errors` holds at most 1000 rows (sorted by row); `errorsTruncated` says whether more rows were rejected.
 */
export interface ContactImportResult {
  readonly total: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly dncSuppressed: number;
  readonly duplicatesInList: number;
  readonly alreadyInCampaign: number;
  readonly errors: readonly ContactImportRowError[];
  readonly errorsTruncated: boolean;
}

/** One Do-Not-Call entry. `campaignId` is `null` for the tenant-wide list. */
export interface DncEntryRecord {
  readonly id: string;
  readonly phone: string;
  readonly campaignId: string | null;
  readonly createdAt: string;
}

export interface AddDncRequest {
  readonly phone: string;
}
