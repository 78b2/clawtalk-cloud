import { BadRequestException, Controller, Get, Inject, Query } from '@nestjs/common';
import { UserRole, type AgentReportResponse, type PeakHoursReportResponse, type VolumeReportResponse } from '@azidtalk/shared-types';
import type { ZodType } from 'zod';
import { TenantContext } from '../../common/tenant-context/tenant-context.js';
import { Roles } from '../auth/roles.decorator.js';
import { ReportsService } from './reports.service.js';
import { rangeQuerySchema, volumeQuerySchema } from './report-range.js';

/** Validates a query string. Unknown keys (a stray `tenant_id`, say) are dropped, never used as a scope. */
function parseQuery<T>(schema: ZodType<T>, query: Record<string, unknown>): T {
  const parsed = schema.safeParse(query);
  if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
  return parsed.data;
}

/**
 * Historical reports (spec 26, task 7.8). Supervisor and above. The tenant is the one bound by the verified token;
 * no query parameter can change it.
 */
@Controller('reports')
export class ReportsController {
  constructor(
    @Inject(ReportsService) private readonly reports: ReportsService,
    @Inject(TenantContext) private readonly tenantContext: TenantContext,
  ) {}

  @Get('volume')
  @Roles(UserRole.SUPERVISOR)
  volume(@Query() query: Record<string, unknown>): Promise<VolumeReportResponse> {
    const q = parseQuery(volumeQuerySchema(), query);
    return this.reports.volume(this.tenantContext.require(), q.granularity, { from: q.from, to: q.to });
  }

  @Get('agents')
  @Roles(UserRole.SUPERVISOR)
  agents(@Query() query: Record<string, unknown>): Promise<AgentReportResponse> {
    const q = parseQuery(rangeQuerySchema(), query);
    return this.reports.agents(this.tenantContext.require(), { from: q.from, to: q.to });
  }

  @Get('peak-hours')
  @Roles(UserRole.SUPERVISOR)
  peakHours(@Query() query: Record<string, unknown>): Promise<PeakHoursReportResponse> {
    const q = parseQuery(rangeQuerySchema(), query);
    return this.reports.peakHours(this.tenantContext.require(), { from: q.from, to: q.to });
  }
}
