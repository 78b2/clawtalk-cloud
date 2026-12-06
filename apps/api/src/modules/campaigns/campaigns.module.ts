import { Module } from '@nestjs/common';
import { CampaignsController } from './campaigns.controller.js';
import { CampaignsService } from './campaigns.service.js';
import { DncController } from './dnc.controller.js';
import { DncService } from './dnc.service.js';

/**
 * Sprint 8: campaigns (8.1), contact lists (8.2) and Do-Not-Call (8.9). `DncService.checkDialable` is the dial check
 * the power dialer calls before every originate. PrismaService is global (DatabaseModule).
 */
@Module({
  controllers: [CampaignsController, DncController],
  providers: [CampaignsService, DncService],
  exports: [DncService],
})
export class CampaignsModule {}
