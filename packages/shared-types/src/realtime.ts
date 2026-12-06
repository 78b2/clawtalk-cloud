/**
 * WebSocket `/realtime` (socket.io 4.8.4, websocket transport only; spec 21 §6, D23).
 * Client: `io(API + REALTIME_NAMESPACE, { transports: ['websocket'], auth: (cb) => cb({ token }) })`.
 * Client -> server messages: none in Sprint 3 (any are ignored).
 */
import type { SessionRevokeReason } from './auth.js';
import type { AgentPresenceMessage } from './presence.js';
import type { VoicemailReceivedMessage } from './routing.js';

export const REALTIME_NAMESPACE = '/realtime';

/** Handshake payload (`auth`). The access token never goes in the URL. */
export interface RealtimeAuth {
  readonly token: string;
}

export type CallEventType = 'call.started' | 'call.answered' | 'call.bridged' | 'call.hungup';

/** Payload of the `call.event` server event. Times are ISO-8601. */
export interface CallEventMessage {
  readonly type: CallEventType;
  readonly callId: string;
  readonly legId: string;
  readonly leg: 'A' | 'B';
  readonly sipUser: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly at: string;
  /** Only on `call.hungup`: the FreeSWITCH hangup cause, e.g. `NORMAL_CLEARING`. */
  readonly cause?: string;
  /** Only on `call.hungup`. */
  readonly billsec?: number;
}

/** Payload of `session.revoked`, sent just before the server disconnects the socket. */
export interface SessionRevokedMessage {
  readonly reason: SessionRevokeReason;
}

/** socket.io typed-events map for the server -> client direction. */
export interface RealtimeServerToClientEvents {
  'call.event': (event: CallEventMessage) => void;
  'agent.presence': (event: AgentPresenceMessage) => void;
  'voicemail.received': (event: VoicemailReceivedMessage) => void;
  'session.revoked': (event: SessionRevokedMessage) => void;
}

/** socket.io typed-events map for client -> server: empty in Sprint 3. */
export type RealtimeClientToServerEvents = Record<never, never>;

/** `connect_error` messages. A bad Origin fails the HTTP upgrade instead (no message). */
export type RealtimeConnectError = 'unauthorized' | 'rate_limited' | 'too_many_connections';
