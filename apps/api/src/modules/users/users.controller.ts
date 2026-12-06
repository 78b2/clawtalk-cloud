import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, Patch, Post, Req } from '@nestjs/common';
import { UserRole, type InviteUserResponse, type TenantUserRecord } from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { UsersService } from './users.service.js';

@Controller('users')
@Roles(UserRole.ADMIN)
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @Get()
  async list(): Promise<TenantUserRecord[]> {
    return this.users.listUsers();
  }

  @Post('invite')
  @HttpCode(HttpStatus.ACCEPTED)
  async invite(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<InviteUserResponse> {
    return this.users.inviteUser(req.user!, body);
  }

  @Patch(':id')
  async update(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<TenantUserRecord> {
    return this.users.updateUser(req.user!, id, body);
  }
}
