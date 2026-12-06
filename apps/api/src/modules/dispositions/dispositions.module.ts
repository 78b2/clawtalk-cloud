import { Module } from '@nestjs/common';
import { DispositionsController } from './dispositions.controller.js';
import { DispositionsService } from './dispositions.service.js';
import { CALLBACK_SCHEDULER, CAMPAIGN_DNC_PORT, RedisCallbackScheduler, UnwiredCampaignDncPort } from './disposition.ports.js';

/**
 * Sprint 8 (8.6-8.8). PrismaService and REDIS_CLIENT are global. The DNC list is wired by the campaigns module through
 * `CAMPAIGN_DNC_PORT`; until then the port is the unwired default and DNC dispositions are refused (fail closed).
 */
@Module({
  controllers: [DispositionsController],
  providers: [
    DispositionsService,
    { provide: CALLBACK_SCHEDULER, useClass: RedisCallbackScheduler },
    { provide: CAMPAIGN_DNC_PORT, useClass: UnwiredCampaignDncPort },
  ],
  exports: [DispositionsService],
})
export class DispositionsModule {}
