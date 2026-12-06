import {
  Controller,
  ForbiddenException,
  Get,
  Inject,
  NotFoundException,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { TelephonyCredentialsResponse } from '@azidtalk/shared-types';
import type { Response } from 'express';
import { SessionLiveness } from '../../common/contracts/session-liveness.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { CredentialIssuer } from './credential-issuer.service.js';

@Controller('telephony')
export class TelephonyController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SessionLiveness) private readonly sessionLiveness: SessionLiveness,
    @Inject(CredentialIssuer) private readonly issuer: CredentialIssuer,
  ) {}

  /**
   * `GET /telephony/credentials` (spec 21 §6). Everything runs in ONE tenant transaction that holds the session
   * row `FOR SHARE` (SessionLiveness), and the credential (including the D2 cutoff read) is minted before it
   * commits. A concurrent logout's UPDATE therefore waits for us, and its cutoff (`its now + TTL`) is written
   * after our expiry was fixed, so a credential issued while logging out is still blocked (§12 "the live-session
   * check wins").
   */
  @Get('credentials')
  async getCredentials(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TelephonyCredentialsResponse> {
    res.setHeader('Cache-Control', 'no-store');
    const auth = req.user!;

    return this.prisma.forCurrentTenant(async (tx) => {
      if (!(await this.sessionLiveness.isLive(tx, auth.sid))) {
        throw new UnauthorizedException({ error: 'unauthorized' });
      }

      const row = await tx.user.findUnique({
        where: { id: auth.sub },
        select: {
          status: true,
          tenant: { select: { status: true } },
          extension: { select: { sipUser: true, enabled: true } },
        },
      });
      if (!row) {
        throw new UnauthorizedException({ error: 'unauthorized' });
      }

      // D14: ACTIVE/DELINQUENT tenants and ACTIVE users only.
      const tenantOk = row.tenant.status === 'ACTIVE' || row.tenant.status === 'DELINQUENT';
      if (!tenantOk || row.status !== 'ACTIVE') {
        throw new ForbiddenException({ error: 'account_disabled' });
      }

      // No extension and a disabled extension get the identical body.
      if (!row.extension || !row.extension.enabled) {
        throw new NotFoundException({ error: 'no_extension' });
      }

      return this.issuer.issueFor(row.extension.sipUser);
    });
  }
}
