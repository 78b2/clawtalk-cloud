import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { BillingModule } from '../billing/billing.module.js';
import { PresenceModule } from '../presence/presence.module.js';
import { EslModule } from '../telephony/esl/esl.module.js';
import { BillingOutboundPolicy } from './outbound-policy.js';
import { DialerController } from './dialer.controller.js';
import { DialerService } from './dialer.service.js';
import { PrismaDialerCampaignDirectory, PrismaDncChecker, PrismaOwnedDidDirectory } from './dialer-directory.js';
import { DialerQueue } from './dialer-queue.js';
import {
  DIALER_ESL_NODES,
  DialerCampaignDirectory,
  DialerRoster,
  DncChecker,
  OutboundPolicy,
  OwnedDidDirectory,
  VoicemailDropPlayer,
} from './dialer-ports.js';
import { PrismaDialerRoster } from './dialer-roster.js';
import { EslVoicemailDropPlayer } from './voicemail-drop-player.js';

/**
 * Sprint 8 power dialer (tasks 8.3 to 8.5), completed in Sprint 12: the voicemail drop resolves on the lead leg's
 * PLAYBACK_STOP, and a PSTN originate needs the spend cap (`BillingOutboundPolicy`) to allow it.
 */
@Module({
  imports: [EslModule, PresenceModule, BillingModule],
  controllers: [DialerController],
  providers: [
    DialerQueue,
    DialerService,
    {
      provide: DIALER_ESL_NODES,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => config.get('FS_ESL_NODES', { infer: true }).map((n) => `${n.host}:${n.port}`),
    },
    { provide: DialerCampaignDirectory, useClass: PrismaDialerCampaignDirectory },
    { provide: DncChecker, useClass: PrismaDncChecker },
    { provide: VoicemailDropPlayer, useClass: EslVoicemailDropPlayer },
    { provide: OutboundPolicy, useClass: BillingOutboundPolicy },
    { provide: OwnedDidDirectory, useClass: PrismaOwnedDidDirectory },
    { provide: DialerRoster, useClass: PrismaDialerRoster },
  ],
  exports: [DialerService, DialerQueue],
})
export class DialerModule {}
