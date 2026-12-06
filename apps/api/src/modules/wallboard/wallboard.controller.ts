import { Controller, Get, Inject, Req } from '@nestjs/common';
import { UserRole } from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { WallboardService } from './wallboard.service.js';
import type { WallboardMetrics } from '@azidtalk/shared-types';

/** Live queue numbers for supervisors (Sprint 7). Scoped to the caller's tenant by the tenant context. */
@Controller('wallboard')
export class WallboardController {
  constructor(@Inject(WallboardService) private readonly wallboard: WallboardService) {}

  @Get('metrics')
  @Roles(UserRole.SUPERVISOR)
  metrics(@Req() req: AuthenticatedRequest): Promise<WallboardMetrics> {
    return this.wallboard.metrics(req.user!.tenantId);
  }
}
