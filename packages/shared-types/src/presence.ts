/** Agent presence status values synced in Redis and `/realtime` (Sprint 4 task 4.8). */
export const AgentStatus = {
  ONLINE: 'ONLINE',
  BUSY: 'BUSY',
  BREAK: 'BREAK',
  WRAP_UP: 'WRAP_UP',
  OFFLINE: 'OFFLINE',
} as const;

export type AgentStatus = (typeof AgentStatus)[keyof typeof AgentStatus];

export interface AgentPresenceRecord {
  readonly userId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly role: string;
  readonly extension: string | null;
  readonly sipUser: string | null;
  readonly status: AgentStatus;
  readonly onCall: boolean;
  readonly afterCallWorkUntil: string | null;
  readonly updatedAt: string;
}

export interface UpdateAgentStatusRequest {
  readonly status: AgentStatus;
}

export interface AgentPresenceMessage {
  readonly userId: string;
  readonly extension: string | null;
  readonly sipUser: string | null;
  readonly status: AgentStatus;
  readonly onCall: boolean;
  readonly afterCallWorkUntil: string | null;
  readonly updatedAt: string;
}
