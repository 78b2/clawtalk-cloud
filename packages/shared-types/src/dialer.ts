/**
 * Sprint 8 power dialer contracts (vault 11_Power_Dialer_Workspace, 07_Redis_Realtime_Presence §3.1). Types and
 * constants only: no runtime dependencies, safe to import from the browser and from Node.
 */

/** Campaign run state in Redis. Only `RUNNING` ever dials; a missing key is `IDLE` and dials nothing. */
export type DialerState = 'IDLE' | 'RUNNING' | 'PAUSED' | 'STOPPED';

/** Where one agent's dial chain is: counting down to the next call, waiting for an agent or a due contact, or on a call. */
export type DialerSessionPhase = 'COUNTDOWN' | 'WAITING' | 'IN_CALL';

/** Pause between calls, set per campaign and enforced by the server (the UI countdown is only a display). */
export const DIALER_PAUSE_MIN_SECONDS = 3;
export const DIALER_PAUSE_MAX_SECONDS = 30;

/** The contact card the agent sees while a call is in progress. */
export interface DialerContactCard {
  readonly contactId: string;
  readonly fullName: string;
  readonly phoneNumber: string;
  readonly customFields: Record<string, string>;
}

export interface DialerSessionRecord {
  readonly phase: DialerSessionPhase;
  /** ISO time of the next originate while `phase` is `COUNTDOWN`, otherwise null. */
  readonly nextDialAt: string | null;
  readonly contact: DialerContactCard | null;
}

/** `GET /dialer/campaigns/:id/status` and the response of start, pause and stop. */
export interface DialerStatusRecord {
  readonly campaignId: string;
  readonly state: DialerState;
  readonly queued: number;
  readonly inFlight: number;
  readonly session: DialerSessionRecord | null;
}

/** `POST /dialer/campaigns/:id/voicemail-drop`: the lead leg got the message and the agent leg was hung up. */
export interface VoicemailDropResponse {
  readonly status: 'dropped';
}
