import { Global, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import { type Observable, Subject } from 'rxjs';
import type { AgentPresenceMessage } from '@azidtalk/shared-types';
import type { TenantId } from '../../database/tenant-id.js';

export interface PresenceChangedEvent {
  readonly tenantId: TenantId;
  readonly message: AgentPresenceMessage;
}

/**
 * In-process bus for tenant-scoped agent presence updates (Sprint 4 task 4.8).
 * PresenceModule publishes after persisting to Redis; RealtimeGateway fans out to `t:<tenantId>:all`.
 */
export abstract class PresenceEventsBus {
  abstract publish(event: PresenceChangedEvent): void;
  abstract readonly events$: Observable<PresenceChangedEvent>;
}

@Injectable()
export class InProcessPresenceEventsBus extends PresenceEventsBus implements OnModuleDestroy {
  private readonly subject = new Subject<PresenceChangedEvent>();
  readonly events$: Observable<PresenceChangedEvent> = this.subject.asObservable();

  publish(event: PresenceChangedEvent): void {
    this.subject.next(event);
  }

  onModuleDestroy(): void {
    this.subject.complete();
  }
}

@Global()
@Module({
  providers: [{ provide: PresenceEventsBus, useClass: InProcessPresenceEventsBus }],
  exports: [PresenceEventsBus],
})
export class PresenceEventsModule {}
