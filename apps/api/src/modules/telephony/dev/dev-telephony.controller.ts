import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Post,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { TelephonyCredentialsResponse } from '@azidtalk/shared-types';
import type { Response } from 'express';
import { z } from 'zod';
import { DependencyUnavailableError } from '../../../common/contracts/index.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { RevocationService } from '../../../redis/revocation.service.js';
import { Public } from '../../auth/public.decorator.js';
import { CredentialIssuer } from '../credential-issuer.service.js';
import { DEV_FIXTURE_TENANTS } from './dev-fixtures.js';

const requestSchema = z.object({
  tenantSlug: z.string().regex(/^[a-z0-9]{3,20}$/),
  extension: z.string().regex(/^[0-9]{3,6}$/),
});
type DevCredentialRequest = z.infer<typeof requestSchema>;

const NOT_FOUND_BODY = { error: 'no_extension' } as const;

/**
 * Spec 20 §8 dev credential issuer (D6), updated in Sprint 3 to return the same `TelephonyCredentialsResponse`
 * shape and enforce Redis revocation cutoffs (`issueFor`).
 */
@Public()
@Controller('dev/telephony')
export class DevTelephonyController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CredentialIssuer) private readonly issuer: CredentialIssuer,
    @Inject(RevocationService) private readonly revocation: RevocationService,
  ) {}

  @Post('credentials')
  @HttpCode(HttpStatus.OK)
  async issue(@Body() body: unknown, @Res({ passthrough: true }) res: Response): Promise<TelephonyCredentialsResponse> {
    res.setHeader('Cache-Control', 'no-store');
    const sipUser = await this.resolveSipUser(parseRequest(body), true);
    try {
      return await this.issuer.issueFor(sipUser);
    } catch (err) {
      if (err instanceof DependencyUnavailableError) {
        throw new ServiceUnavailableException({ error: 'unavailable' });
      }
      throw err;
    }
  }

  @Post('revoke')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revoke(@Body() body: unknown, @Res({ passthrough: true }) res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const sipUser = await this.resolveSipUser(parseRequest(body), false);
    try {
      await this.revocation.revoke(sipUser);
    } catch {
      throw new ServiceUnavailableException({ error: 'unavailable' });
    }
  }

  private async resolveSipUser(req: DevCredentialRequest, enabledOnly: boolean): Promise<string> {
    const tenantId = DEV_FIXTURE_TENANTS.get(req.tenantSlug);
    if (tenantId === undefined) throw new NotFoundException(NOT_FOUND_BODY);
    const row = await this.prisma.withTenant(tenantId, (tx) =>
      tx.sipExtension.findFirst({
        where: { extensionNumber: req.extension, ...(enabledOnly ? { enabled: true } : {}) },
        select: { sipUser: true },
      }),
    );
    if (row === null) throw new NotFoundException(NOT_FOUND_BODY);
    return row.sipUser;
  }
}

function parseRequest(body: unknown): DevCredentialRequest {
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
  return parsed.data;
}
