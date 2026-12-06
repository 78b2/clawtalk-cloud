import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Req } from '@nestjs/common';
import { UserRole, type AutomationRuleRecord, type AutomationTaskRecord, type WebhookHostsRecord } from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { AutomationsService } from './automations.service.js';

/** Sprint 11 administration: rules and the webhook allow-list. Supervisors read, Admins write (vault 34). */
@Controller()
export class AutomationsController {
  constructor(@Inject(AutomationsService) private readonly automations: AutomationsService) {}

  @Get('automations')
  @Roles(UserRole.SUPERVISOR)
  listRules(): Promise<AutomationRuleRecord[]> {
    return this.automations.listRules();
  }

  @Post('automations')
  @Roles(UserRole.ADMIN)
  createRule(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<AutomationRuleRecord> {
    return this.automations.createRule(req.user!.tenantId, body);
  }

  @Patch('automations/:id')
  @Roles(UserRole.ADMIN)
  updateRule(@Param('id') id: string, @Body() body: unknown): Promise<AutomationRuleRecord> {
    return this.automations.updateRule(id, body);
  }

  @Delete('automations/:id')
  @HttpCode(204)
  @Roles(UserRole.ADMIN)
  deleteRule(@Param('id') id: string): Promise<void> {
    return this.automations.deleteRule(id);
  }

  @Get('webhook-hosts')
  @Roles(UserRole.SUPERVISOR)
  listHosts(): Promise<WebhookHostsRecord> {
    return this.automations.listHosts();
  }

  @Put('webhook-hosts')
  @Roles(UserRole.ADMIN)
  replaceHosts(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<WebhookHostsRecord> {
    return this.automations.replaceHosts(req.user!.tenantId, body);
  }

  @Get('automation-tasks')
  @Roles(UserRole.SUPERVISOR)
  listTasks(): Promise<AutomationTaskRecord[]> {
    return this.automations.listTasks();
  }
}
