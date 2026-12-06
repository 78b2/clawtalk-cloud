import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module.js';
import { PresenceModule } from '../presence/presence.module.js';
import { EslModule } from '../telephony/esl/esl.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { FlowExecutorService } from './flow-executor.service.js';
import { OutboundEslServer } from './outbound-esl.server.js';
import { RoutingController } from './routing.controller.js';
import { WallboardController } from '../wallboard/wallboard.controller.js';
import { WallboardService } from '../wallboard/wallboard.service.js';
import { RoutingService } from './routing.service.js';

@Module({
  imports: [EslModule, PresenceModule, StorageModule, BillingModule],
  controllers: [RoutingController, WallboardController],
  providers: [FlowExecutorService, OutboundEslServer, RoutingService, WallboardService],
  exports: [FlowExecutorService, OutboundEslServer],
})
export class RoutingModule {}
