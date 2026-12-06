import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import {
  UserRole,
  type DidNumberRecord,
  type InventoryNumber,
  type NumberPreviewResponse,
  type OwnedCarrierNumber,
} from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { NumbersInventoryService } from './numbers-inventory.service.js';

/**
 * Number shop (Sprint 9). Supervisors search the carrier inventory. Only Admins preview a price (which issues the
 * single-use confirmation token), order/import a number, or release one. Routing controller owns the `/numbers` DID routes.
 */
@Controller('numbers/inventory')
export class NumbersInventoryController {
  constructor(@Inject(NumbersInventoryService) private readonly service: NumbersInventoryService) {}

  @Get('search')
  @Roles(UserRole.SUPERVISOR)
  search(@Query() query: unknown): Promise<InventoryNumber[]> {
    return this.service.search(query);
  }

  @Get('owned')
  @Roles(UserRole.ADMIN)
  listOwned(): Promise<OwnedCarrierNumber[]> {
    return this.service.listOwned();
  }

  @Post('preview')
  @Roles(UserRole.ADMIN)
  @HttpCode(200)
  preview(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<NumberPreviewResponse> {
    return this.service.preview(req.user!.tenantId, body);
  }

  @Post('order')
  @Roles(UserRole.ADMIN)
  order(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<DidNumberRecord> {
    return this.service.order(req.user!.tenantId, req.user!.sub, body);
  }

  @Post('import')
  @Roles(UserRole.ADMIN)
  importOwned(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<DidNumberRecord> {
    return this.service.importOwned(req.user!.tenantId, req.user!.sub, body);
  }
}

/** `POST /numbers/:id/release`: Admin only. Refused (409 `number_in_use`) while a call flow or campaign uses the number. */
@Controller('numbers')
export class NumberReleaseController {
  constructor(@Inject(NumbersInventoryService) private readonly service: NumbersInventoryService) {}

  @Post(':id/release')
  @Roles(UserRole.ADMIN)
  @HttpCode(204)
  release(@Req() req: AuthenticatedRequest, @Param('id') id: string): Promise<void> {
    return this.service.release(req.user!.tenantId, req.user!.sub, id);
  }
}
