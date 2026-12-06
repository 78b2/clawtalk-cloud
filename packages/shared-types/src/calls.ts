export type CdrLegType = 'A' | 'B';

export type CdrDispositionType = 'ANSWERED' | 'BUSY' | 'NO_ANSWER' | 'CANCELED' | 'FAILED';

export interface CdrRecord {
  readonly id: string;
  readonly callId: string;
  readonly legId: string;
  readonly leg: CdrLegType;
  readonly sipUser: string | null;
  readonly userId: string | null;
  readonly callerNumber: string | null;
  readonly destinationNumber: string | null;
  readonly disposition: CdrDispositionType;
  readonly hangupCause: string;
  readonly startedAt: string;
  readonly answeredAt: string | null;
  readonly endedAt: string;
  readonly billsec: number;
}

export interface CdrListResponse {
  readonly items: readonly CdrRecord[];
  readonly total: number;
}
