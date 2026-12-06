import {
  Controller,
  Get,
  HttpCode,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { UserRole, type DialerStatusRecord, type VoicemailDropResponse } from '@azidtalk/shared-types';
import { z } from 'zod';
import { DependencyUnavailableError } from '../../common/contracts/index.js';
import type { TenantId } from '../../database/tenant-id.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { DialerService } from './dialer.service.js';
import { DialerError, type DialerErrorCode } from './dialer-ports.js';

const campaignIdSchema = z.uuid();

const HTTP_STATUS_BY_CODE: Readonly<Record<DialerErrorCode, number>> = {
  not_found: 404,
  forbidden: 403,
  campaign_not_ready: 409,
  no_active_call: 409,
  voicemail_audio_invalid: 422,
  playback_unavailable: 503,
  playback_timeout: 504,
};

/** Maps domain errors to the stable `{ error: code }` body. Dependency messages never reach the client. */
function toHttp(err: unknown): never {
  if (err instanceof DialerError) throw new HttpException({ error: err.code }, HTTP_STATUS_BY_CODE[err.code]);
  if (err instanceof DependencyUnavailableError) throw new ServiceUnavailableException({ error: 'unavailable' });
  throw err;
}

/**
 * Agent controls of the power dialer (Sprint 8). Every call is scoped to the caller's tenant from the verified token,
 * and the caller is the agent whose dial chain is started, paused, stopped or drops voicemail.
 */
@Controller('dialer/campaigns/:campaignId')
export class DialerController {
  constructor(@Inject(DialerService) private readonly dialer: DialerService) {}

  @Get('status')
  @Roles(UserRole.AGENT)
  async status(@Req() req: AuthenticatedRequest, @Param('campaignId') campaignId: string): Promise<DialerStatusRecord> {
    const { tenantId, sub } = caller(req, campaignId);
    return run(() => this.dialer.status(tenantId, campaignId, sub));
  }

  @Post('start')
  @HttpCode(200)
  @Roles(UserRole.AGENT)
  async start(@Req() req: AuthenticatedRequest, @Param('campaignId') campaignId: string): Promise<DialerStatusRecord> {
    const { tenantId, sub } = caller(req, campaignId);
    return run(() => this.dialer.start(tenantId, campaignId, sub));
  }

  @Post('pause')
  @HttpCode(200)
  @Roles(UserRole.AGENT)
  async pause(@Req() req: AuthenticatedRequest, @Param('campaignId') campaignId: string): Promise<DialerStatusRecord> {
    const { tenantId, sub } = caller(req, campaignId);
    return run(() => this.dialer.pause(tenantId, campaignId, sub));
  }

  @Post('stop')
  @HttpCode(200)
  @Roles(UserRole.AGENT)
  async stop(@Req() req: AuthenticatedRequest, @Param('campaignId') campaignId: string): Promise<DialerStatusRecord> {
    const { tenantId, sub } = caller(req, campaignId);
    return run(() => this.dialer.stop(tenantId, campaignId, sub));
  }

  @Post('voicemail-drop')
  @HttpCode(200)
  @Roles(UserRole.AGENT)
  async voicemailDrop(@Req() req: AuthenticatedRequest, @Param('campaignId') campaignId: string): Promise<VoicemailDropResponse> {
    const { tenantId, sub } = caller(req, campaignId);
    return run(() => this.dialer.voicemailDrop(tenantId, campaignId, sub));
  }
}

/** A malformed campaign id and a campaign of another tenant answer the same 404 (as in routing). */
function caller(req: AuthenticatedRequest, campaignId: string): { tenantId: TenantId; sub: string } {
  if (!campaignIdSchema.safeParse(campaignId).success) throw new NotFoundException({ error: 'not_found' });
  const user = req.user!;
  return { tenantId: user.tenantId, sub: user.sub };
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    return toHttp(err);
  }
}
