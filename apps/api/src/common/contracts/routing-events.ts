import { Global, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import type { VoicemailRecord } from '@azidtalk/shared-types';
import { type Observable, Subject } from 'rxjs';
import type { TenantId } from '../../database/tenant-id.js';

export interface VoicemailCreatedEvent {
  readonly tenantId: TenantId;
  readonly voicemail: VoicemailRecord;
}

/**
 * In-process bus for routing/voicemail domain notifications (Sprint 5).
 */
export abstract class RoutingEventsBus {
  abstract publishVoicemail(event: VoicemailCreatedEvent): void;
  abstract readonly voicemails$: Observable<VoicemailCreatedEvent>;
}

@Injectable()
export class InProcessRoutingEventsBus extends RoutingEventsBus implements OnModuleDestroy {
  private readonly voicemailSubject = new Subject<VoicemailCreatedEvent>();
  readonly voicemails$: Observable<VoicemailCreatedEvent> = this.voicemailSubject.asObservable();

  publishVoicemail(event: VoicemailCreatedEvent): void {
    this.voicemailSubject.next(event);
  }

  onModuleDestroy(): void {
    this.voicemailSubject.complete();
  }
}

@Global()
@Module({
  providers: [{ provide: RoutingEventsBus, useClass: InProcessRoutingEventsBus }],
  exports: [RoutingEventsBus],
})
export class RoutingEventsModule {}
