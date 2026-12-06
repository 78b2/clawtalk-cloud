import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { UserRole, type DncEntryRecord } from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { DncService } from './dnc.service.js';

/** The tenant-wide Do-Not-Call list (task 8.9). Supervisors read, Admins change, every change is audited. */
@Controller('dnc')
export class DncController {
  constructor(@Inject(DncService) private readonly dnc: DncService) {}

  @Get()
  @Roles(UserRole.SUPERVISOR)
  list(): Promise<DncEntryRecord[]> {
    return this.dnc.listTenant();
  }

  @Post()
  @Roles(UserRole.ADMIN)
  add(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<DncEntryRecord> {
    return this.dnc.addTenant(req.user!, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @Roles(UserRole.ADMIN)
  remove(@Req() req: AuthenticatedRequest, @Param('id') id: string): Promise<void> {
    return this.dnc.removeTenant(req.user!, id);
  }
}
