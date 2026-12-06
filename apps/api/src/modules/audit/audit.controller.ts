import { BadRequestException, Controller, Get, Inject, Query, Req } from '@nestjs/common';
import { UserRole, type AuditEventPage } from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { listAuditQuerySchema } from './audit.cursor.js';
import { AuditQueryService } from './audit.query.service.js';

/**
 * The audit trail (spec 39). Admins only: the trail records who changed what, including Supervisor interventions, so
 * Supervisors cannot read it. Scoped to the caller's tenant by the guard's tenant binding and by RLS.
 */
@Controller('audit')
@Roles(UserRole.ADMIN)
export class AuditController {
  constructor(@Inject(AuditQueryService) private readonly audit: AuditQueryService) {}

  @Get()
  list(@Req() req: AuthenticatedRequest, @Query() query: unknown): Promise<AuditEventPage> {
    const parsed = listAuditQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
    return this.audit.list(req.user!.tenantId, parsed.data);
  }
}
