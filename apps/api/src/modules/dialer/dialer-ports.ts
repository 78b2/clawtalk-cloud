import type { TenantId } from '../../database/tenant-id.js';

/** Stable codes the controller maps to HTTP (`dialer.controller.ts`). Never a message from a dependency. */
export type DialerErrorCode =
  | 'not_found'
  | 'forbidden'
  | 'campaign_not_ready'
  | 'no_active_call'
  | 'voicemail_audio_invalid'
  | 'playback_unavailable'
  | 'playback_timeout';

export class DialerError extends Error {
  constructor(
    readonly code: DialerErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = 'DialerError';
  }
}

/** The campaign fields the engine reads (the `Campaign` model, task 8.1). */
export interface DialerCampaign {
  readonly id: string;
  readonly name: string;
  readonly status: 'DRAFT' | 'RUNNING' | 'PAUSED' | 'DONE';
  /** The agent group the campaign rings. Null = not configured yet: the campaign cannot dial. */
  readonly ringGroupId: string | null;
  readonly pauseSeconds: number;
  readonly voicemailAudio: string | null;
  /** The `DidNumber` id the campaign presents as caller ID on PSTN calls. Null = none configured. */
  readonly callerDidId?: string | null;
}

/** A lead as the engine needs it: the number to dial and the card the agent sees (the `CampaignContact` model). */
export interface DialerContact {
  readonly id: string;
  readonly fullName: string;
  readonly phoneNumber: string;
  readonly customFields: Record<string, string>;
}

/** An agent who may take this campaign's calls: a member of its ring group, with an enabled extension. */
export interface DialerAgent {
  readonly userId: string;
  readonly tenantSlug: string;
  readonly sipUser: string;
  readonly extension: string | null;
}

/** Campaign, contact and DID reads. Tenant-scoped by the caller; the Prisma adapter runs each read in `withTenant`. */
export abstract class DialerCampaignDirectory {
  abstract findCampaign(tenantId: TenantId, campaignId: string): Promise<DialerCampaign | null>;
  abstract findContact(tenantId: TenantId, contactId: string): Promise<DialerContact | null>;
}

/**
 * The E.164 number of an enabled DID that the tenant owns, or null (the `DidNumber` table, read under the tenant's RLS
 * context). A DID of another tenant is simply not found, so a null means the campaign's caller ID cannot be used.
 */
export abstract class OwnedDidDirectory {
  abstract resolveOwnedDid(tenantId: TenantId, didId: string): Promise<string | null>;
}

/**
 * Do-Not-Call check before every originate (task 8.9: tenant-wide and per-campaign lists). Returns true when the
 * number must not be dialed. A throw means the check could not be made: the contact is requeued with a backoff,
 * never dialed and never dropped.
 */
export abstract class DncChecker {
  abstract isSuppressed(tenantId: TenantId, campaignId: string, phoneNumber: string): Promise<boolean>;
}

/**
 * The outbound spend cap, checked before every PSTN originate (vault 31). Bound to `BillingService.assertCanPlaceOutbound`
 * by `BillingOutboundPolicy`. A throw (`SpendCapReachedError`) means the call is not placed.
 */
export abstract class OutboundPolicy {
  abstract assertCanPlaceOutbound(tenantId: TenantId): Promise<void>;
}

export interface VoicemailDropRequest {
  readonly node: string;
  /** The agent leg (the A-leg, whose Unique-ID is the call id). It is the leg that gets hung up. */
  readonly agentCallId: string;
  /** Already checked against the closed audio alphabet. */
  readonly audio: string;
}

/**
 * Plays the message to the lead leg of an answered call and resolves only when the playback has finished (PLAYBACK_STOP).
 * Rejects otherwise, and the caller then hangs up nothing: `playback_unavailable`, `playback_timeout` or
 * `voicemail_audio_invalid`.
 */
export abstract class VoicemailDropPlayer {
  abstract play(request: VoicemailDropRequest): Promise<void>;
}

/** Which agents may run a campaign, and the tenant slug the originate needs. Backed by the ring group tables. */
export abstract class DialerRoster {
  abstract resolveAgent(tenantId: TenantId, ringGroupId: string, userId: string): Promise<DialerAgent | null>;
}

/** Token for the FreeSWITCH nodes (`host:port`) the originate and hangup go through. */
export const DIALER_ESL_NODES = Symbol('DIALER_ESL_NODES');

/** The playback could not be started (FreeSWITCH refused it, or the node is not connected). The agent stays on the call. */
export class PlaybackUnavailableError extends DialerError {
  constructor() {
    super('playback_unavailable', 'playback is not available');
    this.name = 'PlaybackUnavailableError';
  }
}
