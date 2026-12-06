import { Body, Controller, Get, Inject, Param, Post, Req } from '@nestjs/common';
import { UserRole, type CampaignAnalytics, type DispositionRecord } from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { DispositionsService } from './dispositions.service.js';

/**
 * Sprint 8 (8.6-8.8). Any signed-in user records the disposition of a call (agents dispose their own calls); the
 * campaign numbers are for Supervisors and above. The tenant is the one bound from the verified token, never the body.
 */
@Controller('dispositions')
export class DispositionsController {
  constructor(@Inject(DispositionsService) private readonly dispositions: DispositionsService) {}

  @Post()
  @Roles(UserRole.AGENT)
  record(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<DispositionRecord> {
    return this.dispositions.record(req.user!.sub, body);
  }

  @Get('campaigns/:campaignId/analytics')
  @Roles(UserRole.SUPERVISOR)
  campaignAnalytics(@Param('campaignId') campaignId: string): Promise<CampaignAnalytics> {
    return this.dispositions.campaignAnalytics(campaignId);
  }
}
