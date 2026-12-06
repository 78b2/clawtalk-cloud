import { Global, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import { type Observable, Subject } from 'rxjs';
import type { SessionRevokeReason } from '@azidtalk/shared-types';
import type { TenantId } from '../../database/tenant-id.js';

/** Published after a Session's revocation has been committed (spec 21 §6). */
export interface SessionRevoked {
  readonly type: 'session.revoked';
  readonly tenantId: TenantId;
  readonly sessionId: string;
  readonly userId: string;
  readonly reason: SessionRevokeReason;
  readonly at: Date;
}

export type SessionEvent = SessionRevoked;

/**
 * In-process bus for Session lifecycle events. WP1 publishes `SessionRevoked` (logout, refresh reuse, user
 * disabled); the WP5 gateway sends `session.revoked` to room `s:<sessionId>` and disconnects those sockets.
 *
 * Interface:
 * - Publish only AFTER the revocation is committed, never inside the transaction.
 * - `events$` is hot: subscribers see only events published after they subscribed. No replay, no buffering.
 * - `publish` never throws and never waits for subscribers; a throwing subscriber does not affect others.
 * - Single process only. A multi-instance API needs a Redis-backed adapter (not before Sprint 12); the interface
 *   stays the same.
 */
export abstract class SessionEventsBus {
  abstract publish(event: SessionEvent): void;
  abstract readonly events$: Observable<SessionEvent>;
}

/** The Sprint 3 adapter: one rxjs Subject. */
@Injectable()
export class InProcessSessionEventsBus extends SessionEventsBus implements OnModuleDestroy {
  private readonly subject = new Subject<SessionEvent>();
  readonly events$: Observable<SessionEvent> = this.subject.asObservable();

  publish(event: SessionEvent): void {
    // rxjs reports subscriber errors asynchronously (config.onUnhandledError), so next() does not throw here
    // and one failing subscriber does not stop delivery to the others.
    this.subject.next(event);
  }

  onModuleDestroy(): void {
    this.subject.complete();
  }
}

/** Global so auth (publisher) and realtime (subscriber) share one instance. Imported once by AppModule (WP2). */
@Global()
@Module({
  providers: [{ provide: SessionEventsBus, useClass: InProcessSessionEventsBus }],
  exports: [SessionEventsBus],
})
export class SessionEventsModule {}
