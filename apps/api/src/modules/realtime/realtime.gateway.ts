import { Inject, Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type OnGatewayDisconnect,
  type OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import {
  type CallEventMessage,
  INBOX_MESSAGE_EVENT,
  type InboxMessageEvent,
  REALTIME_NAMESPACE,
  type RealtimeClientToServerEvents,
  type RealtimeConnectError,
  type RealtimeServerToClientEvents,
  type SessionRevokedMessage,
  UserRole,
} from '@azidtalk/shared-types';
import type { Namespace, Socket } from 'socket.io';
import type { Subscription } from 'rxjs';
import {
  type CallEvent,
  CallEventSource,
  type PresenceChangedEvent,
  PresenceEventsBus,
  RATE_LIMIT_RULES,
  RateLimiter,
  RoutingEventsBus,
  type SessionEvent,
  SessionEventsBus,
  SessionLiveness,
  type VoicemailCreatedEvent,
} from '../../common/contracts/index.js';
import { resolveClientIp } from '../../common/http/configure-app.js';
import { isAllowedOrigin } from '../../common/http/origin.js';
import { TenantContext } from '../../common/tenant-context/tenant-context.js';
import type { Env } from '../../config/env.schema.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { TenantId } from '../../database/tenant-id.js';
import { AccessTokenVerifier } from '../auth/access-token.verifier.js';
import { type MessagingEvent, MessagingEventsBus } from '../messaging/messaging-events.js';

const MAX_SOCKETS_PER_USER = 5;
/** Time for `session.revoked` to be flushed before the socket is closed. */
const REVOKE_FLUSH_MS = 20;
/** Revoked session ids are remembered for one access-token lifetime, to close the handshake/revoke race. */
const REVOKED_MEMORY_MS = 15 * 60 * 1000;
const SUPERVISOR_ROLES: ReadonlySet<UserRole> = new Set([UserRole.SUPERVISOR, UserRole.ADMIN, UserRole.SUPER_ADMIN]);

type RealtimeSocket = Socket<RealtimeClientToServerEvents, RealtimeServerToClientEvents>;

class HandshakeRejected extends Error {
  constructor(
    readonly code: RealtimeConnectError,
    readonly reason: string,
  ) {
    super(code);
  }
}

interface SocketMeta {
  readonly userId: string;
  readonly sessionId: string;
  expiryTimer: NodeJS.Timeout | undefined;
}

/** Rooms (spec 21 §6). Tenant first, so no room name can collide across tenants. */
export const realtimeRooms = {
  sipUser: (tenantId: TenantId, sipUser: string) => `t:${tenantId}:sip:${sipUser}`,
  supervisors: (tenantId: TenantId) => `t:${tenantId}:sup`,
  tenantAll: (tenantId: TenantId) => `t:${tenantId}:all`,
  user: (tenantId: TenantId, userId: string) => `t:${tenantId}:u:${userId}`,
  session: (sessionId: string) => `s:${sessionId}`,
};

/**
 * `/realtime` (spec 21 §6, D23). Handshake, in order: Origin (exact `WEB_ORIGIN`, also enforced at the HTTP upgrade
 * by `OriginIoAdapter`) -> `rl:ws:ip:<ip>` 30/min -> access token from `auth.token` only -> live Session and
 * ACTIVE user/tenant (one tenant transaction) -> at most 5 sockets per user. Then the socket joins its own
 * sipUser room, the tenant supervisor room (SUPERVISOR+) and its session room, and is closed at token `exp` and on
 * `SessionRevoked` (after `session.revoked`). Call events go only to `t:<tid>:sup` and `t:<tid>:sip:<sipUser>`.
 */
@Injectable()
@WebSocketGateway({ namespace: REALTIME_NAMESPACE, transports: ['websocket'] })
export class RealtimeGateway implements OnGatewayInit<Namespace>, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeGateway.name);
  private readonly trustProxyHops: number;
  private readonly allowedOrigin: string;
  private readonly socketsByUser = new Map<string, Set<RealtimeSocket>>();
  private readonly socketsBySession = new Map<string, Set<RealtimeSocket>>();
  private readonly socketMeta = new WeakMap<RealtimeSocket, SocketMeta>();
  private readonly recentlyRevoked = new Map<string, number>();
  private subscriptions: Subscription[] = [];

  @WebSocketServer()
  private namespace?: Namespace<RealtimeClientToServerEvents, RealtimeServerToClientEvents>;

  constructor(
    @Inject(ConfigService) config: ConfigService<Env, true>,
    @Inject(AccessTokenVerifier) private readonly verifier: AccessTokenVerifier,
    @Inject(SessionLiveness) private readonly sessionLiveness: SessionLiveness,
    @Inject(RateLimiter) private readonly rateLimiter: RateLimiter,
    @Inject(TenantContext) private readonly tenantContext: TenantContext,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CallEventSource) private readonly callEvents: CallEventSource,
    @Inject(SessionEventsBus) private readonly sessionEvents: SessionEventsBus,
    @Optional() @Inject(PresenceEventsBus) private readonly presenceEvents?: PresenceEventsBus,
    @Optional() @Inject(RoutingEventsBus) private readonly routingEvents?: RoutingEventsBus,
    @Optional() @Inject(MessagingEventsBus) private readonly messagingEvents?: MessagingEventsBus,
  ) {
    this.trustProxyHops = config.get('TRUST_PROXY_HOPS', { infer: true });
    this.allowedOrigin = new URL(config.get('WEB_ORIGIN', { infer: true })).origin;
  }

  onModuleInit(): void {
    this.subscriptions = [
      this.callEvents.events$.subscribe((ev) => this.forwardCallEvent(ev)),
      this.sessionEvents.events$.subscribe((ev) => this.handleSessionEvent(ev)),
      ...(this.presenceEvents
        ? [this.presenceEvents.events$.subscribe((ev) => this.forwardPresenceEvent(ev))]
        : []),
      ...(this.routingEvents
        ? [this.routingEvents.voicemails$.subscribe((ev) => this.forwardVoicemailEvent(ev))]
        : []),
      ...(this.messagingEvents
        ? [this.messagingEvents.events$.subscribe((ev) => this.forwardInboxEvent(ev))]
        : []),
    ];
  }

  onModuleDestroy(): void {
    for (const s of this.subscriptions) s.unsubscribe();
    this.subscriptions = [];
    for (const sock of this.namespace?.sockets.values() ?? []) {
      this.detachSocket(sock);
      sock.disconnect(true);
    }
    this.socketsByUser.clear();
    this.socketsBySession.clear();
  }

  afterInit(ns: Namespace): void {
    this.namespace = ns;
    ns.use((socket, next) => {
      this.authenticateHandshake(socket as RealtimeSocket).then(
        () => next(),
        (err: unknown) => {
          const rejected = err instanceof HandshakeRejected ? err : new HandshakeRejected('unauthorized', 'internal');
          if (!(err instanceof HandshakeRejected)) {
            // Unexpected (e.g. DB down): generic code to the client, detail only in the server log.
            this.logger.warn(`Realtime handshake error: ${err instanceof Error ? err.message : String(err)}`);
          }
          this.logger.debug(`Realtime handshake rejected: ${rejected.code} (${rejected.reason})`);
          next(new Error(rejected.code));
        },
      );
    });
  }

  handleDisconnect(client: RealtimeSocket): void {
    this.detachSocket(client);
  }

  private async authenticateHandshake(socket: RealtimeSocket): Promise<void> {
    const origin = socket.handshake.headers.origin;
    if (!isAllowedOrigin(typeof origin === 'string' ? origin : undefined, this.allowedOrigin)) {
      throw new HandshakeRejected('unauthorized', 'origin');
    }

    const ip = resolveClientIp(socket.conn.remoteAddress, socket.handshake.headers['x-forwarded-for'], this.trustProxyHops);
    // Fails closed: Redis down rejects the handshake like an exceeded limit.
    const rl = await this.rateLimiter.consume(RATE_LIMIT_RULES.wsHandshakePerIp, ip).catch(() => null);
    if (!rl?.allowed) throw new HandshakeRejected('rate_limited', rl ? 'limit' : 'redis');

    // The token comes ONLY from the socket.io `auth` payload, never from the URL or headers.
    const auth: unknown = socket.handshake.auth;
    const token = typeof auth === 'object' && auth !== null ? (auth as { token?: unknown }).token : undefined;
    if (typeof token !== 'string' || token === '') throw new HandshakeRejected('unauthorized', 'no token');

    const verified = await this.verifier.verifyWithMeta(token).catch(() => null);
    if (!verified) throw new HandshakeRejected('unauthorized', 'token');
    const { user, exp } = verified;
    if (exp * 1000 <= Date.now()) throw new HandshakeRejected('unauthorized', 'expired');
    if (this.isRecentlyRevoked(user.sid)) throw new HandshakeRejected('unauthorized', 'revoked');

    const rooms = await this.tenantContext.run(() => {
      this.tenantContext.bind(user.tenantId);
      return this.prisma.forCurrentTenant(async (tx) => {
        if (!(await this.sessionLiveness.isLive(tx, user.sid))) return null;
        const row = await tx.user.findUnique({
          where: { id: user.sub },
          select: {
            status: true,
            role: true,
            tenant: { select: { status: true } },
            extension: { select: { sipUser: true, enabled: true } },
          },
        });
        if (!row || row.status !== 'ACTIVE') return null;
        if (row.tenant.status !== 'ACTIVE' && row.tenant.status !== 'DELINQUENT') return null;

        const list = [realtimeRooms.session(user.sid), realtimeRooms.tenantAll(user.tenantId), realtimeRooms.user(user.tenantId, user.sub)];
        if (row.extension?.enabled) list.push(realtimeRooms.sipUser(user.tenantId, row.extension.sipUser));
        if (SUPERVISOR_ROLES.has(row.role)) list.push(realtimeRooms.supervisors(user.tenantId));
        return list;
      });
    });
    if (!rooms) throw new HandshakeRejected('unauthorized', 'session or user not live');
    // Re-check after the awaits: a revoke committed while we were reading must still win.
    if (this.isRecentlyRevoked(user.sid)) throw new HandshakeRejected('unauthorized', 'revoked');

    // Check and reserve synchronously (no await in between), so concurrent handshakes cannot exceed the cap.
    if ((this.socketsByUser.get(user.sub)?.size ?? 0) >= MAX_SOCKETS_PER_USER) {
      throw new HandshakeRejected('too_many_connections', 'cap');
    }
    const meta: SocketMeta = { userId: user.sub, sessionId: user.sid, expiryTimer: undefined };
    this.attachSocket(socket, meta);
    // If the transport closes before the connection completes, `handleDisconnect` never runs: free the slot here.
    socket.conn.once('close', () => this.detachSocket(socket));

    try {
      await socket.join(rooms);
    } catch (err) {
      this.detachSocket(socket);
      throw err;
    }
    meta.expiryTimer = setTimeout(() => socket.disconnect(true), Math.max(0, exp * 1000 - Date.now()));
    meta.expiryTimer.unref();
  }

  private attachSocket(socket: RealtimeSocket, meta: SocketMeta): void {
    this.socketMeta.set(socket, meta);
    addTo(this.socketsByUser, meta.userId, socket);
    addTo(this.socketsBySession, meta.sessionId, socket);
  }

  /** Idempotent. */
  private detachSocket(socket: RealtimeSocket): void {
    const meta = this.socketMeta.get(socket);
    if (!meta) return;
    clearTimeout(meta.expiryTimer);
    this.socketMeta.delete(socket);
    removeFrom(this.socketsByUser, meta.userId, socket);
    removeFrom(this.socketsBySession, meta.sessionId, socket);
  }

  private forwardCallEvent(ev: CallEvent): void {
    if (!this.namespace) return;
    const message: CallEventMessage = {
      type: ev.type,
      callId: ev.callId,
      legId: ev.legId,
      leg: ev.leg,
      sipUser: ev.sipUser,
      from: ev.caller,
      to: ev.destination,
      at: ev.at.toISOString(),
      ...(ev.type === 'call.hungup' ? { cause: ev.cause, billsec: ev.billsec } : {}),
    };
    // `sipUser` is already proven to belong to `tenantId` by the mapper (prefix == slug); rooms are tenant-keyed.
    const rooms = [realtimeRooms.supervisors(ev.tenantId)];
    if (ev.sipUser !== null) rooms.push(realtimeRooms.sipUser(ev.tenantId, ev.sipUser));
    this.namespace.to(rooms).emit('call.event', message);
  }

  private forwardPresenceEvent(ev: PresenceChangedEvent): void {
    if (!this.namespace) return;
    this.namespace.to(realtimeRooms.tenantAll(ev.tenantId)).emit('agent.presence', ev.message);
  }

  private forwardVoicemailEvent(ev: VoicemailCreatedEvent): void {
    if (!this.namespace) return;
    // Same audience as GET /voicemails: Supervisors, plus the recipient.
    const rooms = [realtimeRooms.supervisors(ev.tenantId)];
    if (ev.voicemail.recipientUserId) rooms.push(realtimeRooms.user(ev.tenantId, ev.voicemail.recipientUserId));
    this.namespace.to(rooms).emit('voicemail.received', { voicemail: ev.voicemail });
  }

  /**
   * `inbox.message` (Sprint 10): to the assignee and the supervisors, or to the whole tenant while the conversation is
   * unassigned. Identifiers only: agents fetch the thread over REST. The event is not in RealtimeServerToClientEvents,
   * so it is emitted through this narrow view of the namespace.
   */
  private forwardInboxEvent(ev: MessagingEvent): void {
    if (!this.namespace) return;
    type InboxEmitter = { to(rooms: string[]): { emit(event: typeof INBOX_MESSAGE_EVENT, payload: InboxMessageEvent): void } };
    const rooms = [realtimeRooms.supervisors(ev.tenantId)];
    if (ev.message.assignedUserId) rooms.push(realtimeRooms.user(ev.tenantId, ev.message.assignedUserId));
    else rooms.push(realtimeRooms.tenantAll(ev.tenantId));
    (this.namespace as unknown as InboxEmitter).to(rooms).emit(INBOX_MESSAGE_EVENT, ev.message);
  }

  private handleSessionEvent(ev: SessionEvent): void {
    if (ev.type !== 'session.revoked') return;
    this.rememberRevoked(ev.sessionId);
    const sockets = this.socketsBySession.get(ev.sessionId);
    if (!sockets) return;
    const payload: SessionRevokedMessage = { reason: ev.reason };
    for (const sock of [...sockets]) {
      this.detachSocket(sock);
      sock.emit('session.revoked', payload);
      setTimeout(() => sock.disconnect(true), REVOKE_FLUSH_MS).unref();
    }
  }

  private rememberRevoked(sessionId: string): void {
    const now = Date.now();
    for (const [sid, until] of this.recentlyRevoked) {
      if (until > now) break;
      this.recentlyRevoked.delete(sid);
    }
    this.recentlyRevoked.delete(sessionId);
    this.recentlyRevoked.set(sessionId, now + REVOKED_MEMORY_MS);
  }

  private isRecentlyRevoked(sessionId: string): boolean {
    const until = this.recentlyRevoked.get(sessionId);
    return until !== undefined && until > Date.now();
  }
}

function addTo<V>(map: Map<string, Set<V>>, key: string, value: V): void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(value);
}

function removeFrom<V>(map: Map<string, Set<V>>, key: string, value: V): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) map.delete(key);
}
