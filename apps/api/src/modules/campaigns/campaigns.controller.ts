import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { CONTACT_IMPORT_MAX_BYTES, UserRole, type CampaignRecord, type ContactImportResult, type DncEntryRecord } from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { DncService } from './dnc.service.js';
import { CampaignsService } from './campaigns.service.js';
import { assertCsvMediaType, readCappedText } from './raw-body.js';

/**
 * Campaign administration (Sprint 8, task 8.1), contact-list upload (task 8.2) and the per-campaign Do-Not-Call list
 * (task 8.9). Supervisors read, Admins write. The caller ID is never typed freely: it must be one of the tenant's DIDs.
 */
@Controller('campaigns')
export class CampaignsController {
  constructor(
    @Inject(CampaignsService) private readonly campaigns: CampaignsService,
    @Inject(DncService) private readonly dnc: DncService,
  ) {}

  @Get()
  @Roles(UserRole.SUPERVISOR)
  list(): Promise<CampaignRecord[]> {
    return this.campaigns.list();
  }

  @Post()
  @Roles(UserRole.ADMIN)
  create(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<CampaignRecord> {
    return this.campaigns.create(req.user!, body);
  }

  @Get(':id')
  @Roles(UserRole.SUPERVISOR)
  get(@Param('id') id: string): Promise<CampaignRecord> {
    return this.campaigns.get(id);
  }

  @Patch(':id')
  @Roles(UserRole.ADMIN)
  update(@Param('id') id: string, @Body() body: unknown): Promise<CampaignRecord> {
    return this.campaigns.update(id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @Roles(UserRole.ADMIN)
  remove(@Param('id') id: string): Promise<void> {
    return this.campaigns.remove(id);
  }

  /**
   * Upload of a contact list: the raw CSV text as the body (`text/csv`, at most 2 MB), with the column mapping as JSON
   * in the `mapping` query parameter. Replies with per-row results. The body is read here, not by the JSON parser.
   */
  @Post(':id/contacts/import')
  @HttpCode(200)
  @Roles(UserRole.ADMIN)
  async importContacts(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Query('mapping') mapping: string | undefined,
  ): Promise<ContactImportResult> {
    assertCsvMediaType(req);
    const csv = await readCappedText(req, CONTACT_IMPORT_MAX_BYTES);
    return this.campaigns.importContacts(req.user!, id, csv, mapping);
  }

  @Get(':id/dnc')
  @Roles(UserRole.SUPERVISOR)
  listCampaignDnc(@Param('id') id: string): Promise<DncEntryRecord[]> {
    return this.dnc.listCampaign(id);
  }

  @Post(':id/dnc')
  @Roles(UserRole.ADMIN)
  addCampaignDnc(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Body() body: unknown): Promise<DncEntryRecord> {
    return this.dnc.addCampaign(req.user!, id, body);
  }

  @Delete(':id/dnc/:entryId')
  @HttpCode(204)
  @Roles(UserRole.ADMIN)
  removeCampaignDnc(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Param('entryId') entryId: string): Promise<void> {
    return this.dnc.removeCampaign(req.user!, id, entryId);
  }
}
