import {
  type AgentPresenceMessage,
  type CallEventMessage,
  REALTIME_NAMESPACE,
  type RealtimeClientToServerEvents,
  type RealtimeServerToClientEvents,
  type SessionRevokedMessage,
} from '@azidtalk/shared-types';
import { io, type Socket } from 'socket.io-client';

export type RealtimeSocket = Socket<RealtimeServerToClientEvents, RealtimeClientToServerEvents>;

export interface RealtimeClientOptions {
  apiUrl: string;
  getToken: () => Promise<string | null>;
  onConnectionChange: (connected: boolean) => void;
  onCallEvent: (event: CallEventMessage) => void;
  onAgentPresence?: (event: AgentPresenceMessage) => void;
  onVoicemail?: () => void;
  onSessionRevoked: (event: SessionRevokedMessage) => void;
}

/** Connects to Socket.IO `/realtime` over WebSocket only, refreshing token dynamically via `auth` callback (D23). */
export function connectRealtime(opts: RealtimeClientOptions): RealtimeSocket {
  const base = opts.apiUrl.replace(/\/+$/, '');
  const socket: RealtimeSocket = io(`${base}${REALTIME_NAMESPACE}`, {
    transports: ['websocket'],
    reconnection: true,
    reconnectionDelay: 1_000,
    reconnectionDelayMax: 10_000,
    auth: (cb) => {
      void opts
        .getToken()
        .then((token) => cb({ token: token ?? '' }))
        .catch(() => cb({ token: '' }));
    },
  });

  socket.on('connect', () => opts.onConnectionChange(true));
  socket.on('disconnect', () => opts.onConnectionChange(false));
  socket.on('connect_error', () => opts.onConnectionChange(false));
  socket.on('call.event', (event) => opts.onCallEvent(event));
  socket.on('agent.presence', (event) => opts.onAgentPresence?.(event));
  socket.on('voicemail.received', () => opts.onVoicemail?.());
  socket.on('session.revoked', (event) => opts.onSessionRevoked(event));

  return socket;
}
