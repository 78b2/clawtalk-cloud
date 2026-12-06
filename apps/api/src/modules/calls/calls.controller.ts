import { BadRequestException, Controller, Get, Inject, Query, Req } from '@nestjs/common';
import { UserRole, type CdrListResponse } from '@azidtalk/shared-types';
import { z } from 'zod';
import { ROLE_RANK } from '../../common/rbac/roles.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
  disposition: z.enum(['ANSWERED', 'BUSY', 'NO_ANSWER', 'CANCELED', 'FAILED']).optional(),
});

@Controller('calls')
export class CallsController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Get('cdrs')
  async listCdrs(@Req() req: AuthenticatedRequest, @Query() query: Record<string, unknown>): Promise<CdrListResponse> {
    const parsed = querySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException({ error: 'bad_request' });
    }
    const { limit, offset, disposition } = parsed.data;
    const auth = req.user!;
    const isSupervisorOrHigher = ROLE_RANK[auth.role] >= ROLE_RANK[UserRole.SUPERVISOR];

    return this.prisma.forCurrentTenant(async (tx) => {
      const where = {
        ...(disposition ? { disposition } : {}),
        // By owner, never by SIP User: an extension can be reassigned to someone else.
        ...(isSupervisorOrHigher ? {} : { userId: auth.sub }),
      };

      const [rows, total] = await Promise.all([
        tx.cdr.findMany({
          where,
          orderBy: { startedAt: 'desc' },
          take: limit,
          skip: offset,
          select: {
            id: true,
            callId: true,
            legUuid: true,
            leg: true,
            sipUser: true,
            userId: true,
            callerNumber: true,
            destinationNumber: true,
            disposition: true,
            hangupCause: true,
            startedAt: true,
            answeredAt: true,
            endedAt: true,
            billsec: true,
          },
        }),
        tx.cdr.count({ where }),
      ]);

      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          callId: r.callId,
          legId: r.legUuid,
          leg: r.leg,
          sipUser: r.sipUser,
          userId: r.userId,
          callerNumber: r.callerNumber,
          destinationNumber: r.destinationNumber,
          disposition: r.disposition,
          hangupCause: r.hangupCause,
          startedAt: r.startedAt.toISOString(),
          answeredAt: r.answeredAt ? r.answeredAt.toISOString() : null,
          endedAt: r.endedAt.toISOString(),
          billsec: r.billsec,
        })),
      };
    });
  }
}
