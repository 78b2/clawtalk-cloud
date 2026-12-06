import { BadRequestException, Body, Controller, Get, Inject, Put, Req } from '@nestjs/common';
import { AgentStatus, type AgentPresenceMessage, type AgentPresenceRecord } from '@azidtalk/shared-types';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { PresenceService } from './presence.service.js';

const updateStatusSchema = z.object({
  status: z.enum([AgentStatus.ONLINE, AgentStatus.BUSY, AgentStatus.BREAK, AgentStatus.OFFLINE]),
});

@Controller('agents')
export class PresenceController {
  constructor(@Inject(PresenceService) private readonly presence: PresenceService) {}

  @Get('presence')
  async listPresence(@Req() req: AuthenticatedRequest): Promise<AgentPresenceRecord[]> {
    return this.presence.listTenantPresence(req.user!.tenantId);
  }

  @Put('me/status')
  async updateMyStatus(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<AgentPresenceMessage> {
    const parsed = updateStatusSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ error: 'bad_request' });
    }
    const auth = req.user!;
    return this.presence.setMyStatus(auth.tenantId, auth.sub, parsed.data.status);
  }

  @Put('me/acw/complete')
  async completeMyAcw(@Req() req: AuthenticatedRequest): Promise<AgentPresenceMessage> {
    const auth = req.user!;
    return this.presence.completeAcw(auth.tenantId, auth.sub);
  }
}
