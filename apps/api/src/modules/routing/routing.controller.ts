import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Req, StreamableFile } from '@nestjs/common';
import {
  UserRole,
  type CallFlowRecord,
  type CallRecordingRecord,
  type DidNumberRecord,
  type RingGroupRecord,
  type VoicemailRecord,
} from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { RoutingService } from './routing.service.js';

/**
 * Sprint 5 routing administration. Supervisors read, Admins write. There is no "create number" route on purpose: a DID
 * is globally unique and proves ownership of a phone number, so numbers come from provisioning (Sprint 9), never
 * from tenant input.
 */
@Controller()
export class RoutingController {
  constructor(@Inject(RoutingService) private readonly routing: RoutingService) {}

  @Get('call-flows')
  @Roles(UserRole.SUPERVISOR)
  listFlows(): Promise<CallFlowRecord[]> {
    return this.routing.listFlows();
  }

  @Post('call-flows')
  @Roles(UserRole.ADMIN)
  createFlow(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<CallFlowRecord> {
    return this.routing.createFlow(req.user!.tenantId, body);
  }

  @Get('call-flows/:id/versions')
  @Roles(UserRole.SUPERVISOR)
  listVersions(@Param('id') id: string) {
    return this.routing.listVersions(id);
  }

  @Post('call-flows/:id/versions/:version/restore')
  @Roles(UserRole.ADMIN)
  restoreVersion(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Param('version') version: string): Promise<CallFlowRecord> {
    return this.routing.restoreVersion(req.user!, id, Number(version));
  }

  @Patch('call-flows/:id')
  @Roles(UserRole.ADMIN)
  updateFlow(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Body() body: unknown): Promise<CallFlowRecord> {
    return this.routing.updateFlow(req.user!, id, body);
  }

  @Delete('call-flows/:id')
  @HttpCode(204)
  @Roles(UserRole.ADMIN)
  deleteFlow(@Param('id') id: string): Promise<void> {
    return this.routing.deleteFlow(id);
  }

  @Get('numbers')
  @Roles(UserRole.SUPERVISOR)
  listDids(): Promise<DidNumberRecord[]> {
    return this.routing.listDids();
  }

  @Patch('numbers/:id')
  @Roles(UserRole.ADMIN)
  updateDid(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Body() body: unknown): Promise<DidNumberRecord> {
    return this.routing.updateDid(req.user!, id, body);
  }

  @Get('ring-groups')
  @Roles(UserRole.SUPERVISOR)
  listGroups(): Promise<RingGroupRecord[]> {
    return this.routing.listGroups();
  }

  @Post('ring-groups')
  @Roles(UserRole.ADMIN)
  createGroup(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<RingGroupRecord> {
    return this.routing.createGroup(req.user!.tenantId, body);
  }

  @Patch('ring-groups/:id')
  @Roles(UserRole.ADMIN)
  updateGroup(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Body() body: unknown): Promise<RingGroupRecord> {
    return this.routing.updateGroup(req.user!.tenantId, id, body);
  }

  @Delete('ring-groups/:id')
  @HttpCode(204)
  @Roles(UserRole.ADMIN)
  deleteGroup(@Param('id') id: string): Promise<void> {
    return this.routing.deleteGroup(id);
  }

  @Get('voicemails')
  listVoicemails(@Req() req: AuthenticatedRequest): Promise<VoicemailRecord[]> {
    return this.routing.listVoicemails(req.user!);
  }

  @Patch('voicemails/:id')
  markVoicemail(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Body() body: unknown): Promise<VoicemailRecord> {
    return this.routing.markVoicemail(req.user!, id, body);
  }

  @Get('voicemails/:id/audio')
  async voicemailAudio(@Req() req: AuthenticatedRequest, @Param('id') id: string): Promise<StreamableFile> {
    return new StreamableFile(await this.routing.voicemailAudio(req.user!, id), { type: 'audio/wav' });
  }

  @Get('recordings')
  @Roles(UserRole.SUPERVISOR)
  listRecordings(): Promise<CallRecordingRecord[]> {
    return this.routing.listRecordings();
  }

  @Get('recordings/:id/audio')
  @Roles(UserRole.SUPERVISOR)
  async recordingAudio(@Param('id') id: string): Promise<StreamableFile> {
    return new StreamableFile(await this.routing.recordingAudio(id), { type: 'audio/wav' });
  }
}
