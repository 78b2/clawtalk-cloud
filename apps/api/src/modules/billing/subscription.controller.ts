import { Controller, Get, Inject, Req } from '@nestjs/common';
import { UserRole } from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { type SubscriptionView, SubscriptionService } from './subscription.service.js';

/** The workspace's plan, limits and usage. Administrators only; read-only. */
@Controller('billing')
export class SubscriptionController {
  constructor(@Inject(SubscriptionService) private readonly subscriptions: SubscriptionService) {}

  @Get('subscription')
  @Roles(UserRole.ADMIN)
  subscription(@Req() _req: AuthenticatedRequest): Promise<SubscriptionView> {
    return this.subscriptions.viewForCurrentTenant();
  }
}
