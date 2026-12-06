import { Controller, HttpCode, HttpStatus, Inject, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { UserRole, type SupervisorInterventionMode, type SupervisorInterventionResponse } from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { SupervisorService } from './supervisor.service.js';

/**
 * Sprint 7 supervisor controls (spec 25): Listen (7.5), Whisper (7.6) and Barge-in (7.7) on an agent's live call.
 * SUPERVISOR and above only (the class-level `@Roles`), and always inside the caller's tenant.
 */
@Controller('supervisor')
@Roles(UserRole.SUPERVISOR)
export class SupervisorController {
  constructor(@Inject(SupervisorService) private readonly supervisor: SupervisorService) {}

  @Post('agents/:agentId/listen')
  @HttpCode(HttpStatus.ACCEPTED)
  listen(@Param('agentId', ParseUUIDPipe) agentId: string, @Req() req: AuthenticatedRequest): Promise<SupervisorInterventionResponse> {
    return this.intervene(req, agentId, 'listen');
  }

  @Post('agents/:agentId/whisper')
  @HttpCode(HttpStatus.ACCEPTED)
  whisper(@Param('agentId', ParseUUIDPipe) agentId: string, @Req() req: AuthenticatedRequest): Promise<SupervisorInterventionResponse> {
    return this.intervene(req, agentId, 'whisper');
  }

  @Post('agents/:agentId/barge')
  @HttpCode(HttpStatus.ACCEPTED)
  barge(@Param('agentId', ParseUUIDPipe) agentId: string, @Req() req: AuthenticatedRequest): Promise<SupervisorInterventionResponse> {
    return this.intervene(req, agentId, 'barge');
  }

  private intervene(req: AuthenticatedRequest, agentId: string, mode: SupervisorInterventionMode): Promise<SupervisorInterventionResponse> {
    const user = req.user!;
    return this.supervisor.intervene(user.tenantId, user.sub, agentId, mode);
  }
}
