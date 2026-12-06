import { Global, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import type { InboxMessageEvent } from '@azidtalk/shared-types';
import { type Observable, Subject } from 'rxjs';
import type { TenantId } from '../../database/tenant-id.js';

/** A committed inbox change: a new inbound message, or an applied delivery-status change. Identifiers only. */
export interface MessagingEvent {
  readonly tenantId: TenantId;
  readonly message: InboxMessageEvent;
}

/** In-process bus for messaging events. The realtime gateway forwards them to the right agents. */
export abstract class MessagingEventsBus {
  abstract publish(event: MessagingEvent): void;
  abstract readonly events$: Observable<MessagingEvent>;
}

@Injectable()
export class InProcessMessagingEventsBus extends MessagingEventsBus implements OnModuleDestroy {
  private readonly subject = new Subject<MessagingEvent>();
  readonly events$: Observable<MessagingEvent> = this.subject.asObservable();

  publish(event: MessagingEvent): void {
    this.subject.next(event);
  }

  onModuleDestroy(): void {
    this.subject.complete();
  }
}

@Global()
@Module({
  providers: [{ provide: MessagingEventsBus, useClass: InProcessMessagingEventsBus }],
  exports: [MessagingEventsBus],
})
export class MessagingEventsModule {}
