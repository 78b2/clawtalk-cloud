import { Inject, Injectable } from '@nestjs/common';
import type { TenantId } from '../../database/tenant-id.js';
import { PrismaService } from '../../database/prisma.service.js';
import { DialerRoster, type DialerAgent } from './dialer-ports.js';

/**
 * Ring group membership and the agent's SIP identity, in one tenant transaction (`withTenant`, not the request
 * context, because the engine's timers run outside any request). Only ACTIVE users with an enabled extension qualify.
 */
@Injectable()
export class PrismaDialerRoster extends DialerRoster {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {
    super();
  }

  async resolveAgent(tenantId: TenantId, ringGroupId: string, userId: string): Promise<DialerAgent | null> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const member = await tx.ringGroupMember.findFirst({
        where: { ringGroupId, userId },
        select: {
          user: {
            select: {
              id: true,
              status: true,
              extension: { select: { extensionNumber: true, sipUser: true, enabled: true } },
            },
          },
        },
      });
      const user = member?.user;
      if (!user || user.status !== 'ACTIVE' || !user.extension?.enabled) return null;
      const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } });
      if (!tenant) return null;
      return {
        userId: user.id,
        tenantSlug: tenant.slug,
        sipUser: user.extension.sipUser,
        extension: user.extension.extensionNumber,
      };
    });
  }
}
