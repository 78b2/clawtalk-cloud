import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { SubscriptionService } from '../billing/subscription.service.js';
import {
  SessionRevokeReason,
  UserRole,
  type InviteUserResponse,
  type TenantUserRecord,
} from '@azidtalk/shared-types';
import { z } from 'zod';
import { RATE_LIMIT_RULES, RateLimiter, SessionEventsBus, SipRevoker } from '../../common/contracts/index.js';
import { ROLE_RANK } from '../../common/rbac/roles.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { VerifiedAccessToken } from '../auth/access-token.verifier.js';
import { PasswordHasher } from '../auth/password-hasher.js';

const INVITED_HASH_PLACEHOLDER = '!INVITED!';

const inviteSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(255),
  firstName: z.string().trim().min(1).max(64),
  lastName: z.string().trim().min(1).max(64),
  role: z.enum([UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.SUPERVISOR, UserRole.AGENT]),
  extensionNumber: z
    .string()
    .trim()
    .regex(/^[0-9]{3,6}$/)
    .nullable()
    .optional(),
  password: z.string().min(8).max(1024).optional(),
});

const updateUserSchema = z
  .object({
    firstName: z.string().trim().min(1).max(64).optional(),
    lastName: z.string().trim().min(1).max(64).optional(),
    role: z.enum([UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.SUPERVISOR, UserRole.AGENT]).optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
    extensionNumber: z
      .string()
      .trim()
      .regex(/^[0-9]{3,6}$/)
      .nullable()
      .optional(),
    extensionEnabled: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'empty update' });

const uuidSchema = z.string().uuid();

function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } };
  return e.code === 'P2002' || e.code === '23505' || e.meta?.driverAdapterError?.cause?.originalCode === '23505';
}

const userSelect = {
  id: true,
  email: true,
  role: true,
  status: true,
  firstName: true,
  lastName: true,
  createdAt: true,
  extension: {
    select: {
      id: true,
      extensionNumber: true,
      sipUser: true,
      enabled: true,
    },
  },
} as const;

function toRecord(row: {
  id: string;
  email: string;
  role: UserRole;
  status: 'ACTIVE' | 'INVITED' | 'SUSPENDED';
  firstName: string;
  lastName: string;
  createdAt: Date;
  extension: { id: string; extensionNumber: string; sipUser: string; enabled: boolean } | null;
}): TenantUserRecord {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    status: row.status,
    firstName: row.firstName,
    lastName: row.lastName,
    createdAt: row.createdAt.toISOString(),
    extension: row.extension,
  };
}

@Injectable()
export class UsersService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
    @Inject(SipRevoker) private readonly sipRevoker: SipRevoker,
    @Inject(SessionEventsBus) private readonly sessionEvents: SessionEventsBus,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(SubscriptionService) private readonly subscriptions: SubscriptionService,
  ) {}

  async listUsers(): Promise<TenantUserRecord[]> {
    const rows = await this.prisma.forCurrentTenant((tx) =>
      tx.user.findMany({
        orderBy: [{ createdAt: 'asc' }, { email: 'asc' }],
        select: userSelect,
      }),
    );
    return rows.map(toRecord);
  }

  /**
   * Task 4.10 + L9: Invite / create a user in the caller's tenant.
   * Always returns `{ accepted: true }` (HTTP 202) even when `email` already exists in ANY tenant,
   * closing the cross-tenant `users.email` uniqueness oracle.
   */
  async inviteUser(actor: VerifiedAccessToken, rawBody: unknown): Promise<InviteUserResponse> {
    const parsed = inviteSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ error: 'bad_request' });
    }
    const dto = parsed.data;
    if (ROLE_RANK[dto.role] > ROLE_RANK[actor.role]) {
      throw new ForbiddenException({ error: 'forbidden' });
    }

    // Bounds both argon2 work and probing for emails that exist elsewhere (spec 22 §5: the oracle itself is open).
    const limit = await this.limiter.consume(RATE_LIMIT_RULES.invitePerTenant, actor.tenantId);
    if (!limit.allowed) throw new HttpException({ error: 'rate_limited' }, 429);

    const passwordHash = dto.password ? await this.hasher.hash(dto.password) : INVITED_HASH_PLACEHOLDER;
    const status = dto.password ? 'ACTIVE' : 'INVITED';

    await this.prisma.forCurrentTenant(async (tx) => {
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: actor.tenantId },
        select: { slug: true },
      });
      await this.subscriptions.assertSeatAvailable(tx);

      await tx.$executeRaw`SAVEPOINT invite_user_sp`;
      let userId: string;
      try {
        const created = await tx.user.create({
          data: {
            tenantId: actor.tenantId,
            email: dto.email,
            passwordHash,
            role: dto.role,
            status,
            firstName: dto.firstName,
            lastName: dto.lastName,
          },
          select: { id: true },
        });
        userId = created.id;
        await tx.$executeRaw`RELEASE SAVEPOINT invite_user_sp`;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT invite_user_sp`;
        return;
      }

      if (dto.extensionNumber) {
        await tx.$executeRaw`SAVEPOINT invite_ext_sp`;
        try {
          await tx.sipExtension.create({
            data: {
              tenantId: actor.tenantId,
              userId,
              extensionNumber: dto.extensionNumber,
              tenantSlug: tenant.slug,
              sipUser: `${tenant.slug}-${dto.extensionNumber}`,
              enabled: true,
            },
          });
          await tx.$executeRaw`RELEASE SAVEPOINT invite_ext_sp`;
        } catch (err) {
          if (!isUniqueViolation(err)) throw err;
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT invite_ext_sp`;
        }
      }
    });

    return { accepted: true };
  }

  async updateUser(
    actor: VerifiedAccessToken,
    rawTargetId: string,
    rawBody: unknown,
  ): Promise<TenantUserRecord> {
    if (!uuidSchema.safeParse(rawTargetId).success) {
      throw new BadRequestException({ error: 'bad_request' });
    }
    const parsed = updateUserSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ error: 'bad_request' });
    }
    const dto = parsed.data;

    if (dto.role !== undefined && ROLE_RANK[dto.role] > ROLE_RANK[actor.role]) {
      throw new ForbiddenException({ error: 'forbidden' });
    }
    if (
      rawTargetId === actor.sub &&
      (dto.status === 'SUSPENDED' || (dto.role !== undefined && dto.role !== actor.role))
    ) {
      throw new BadRequestException({ error: 'bad_request' });
    }

    const result = await this.prisma.forCurrentTenant(async (tx) => {
      const existing = await tx.user.findUnique({
        where: { id: rawTargetId },
        select: {
          ...userSelect,
          tenant: { select: { slug: true } },
        },
      });
      if (!existing) {
        throw new NotFoundException({ error: 'not_found' });
      }
      if (ROLE_RANK[existing.role] > ROLE_RANK[actor.role]) {
        throw new ForbiddenException({ error: 'forbidden' });
      }

      if (dto.extensionEnabled !== undefined && dto.extensionNumber === undefined && !existing.extension) {
        throw new BadRequestException({ error: 'bad_request' });
      }

      await tx.user.update({
        where: { id: rawTargetId },
        data: {
          ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
          ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
          ...(dto.role !== undefined ? { role: dto.role } : {}),
          ...(dto.status !== undefined ? { status: dto.status } : {}),
        },
      });

      const oldSipUser = existing.extension?.sipUser ?? null;

      if (dto.extensionNumber === null) {
        if (existing.extension) {
          await tx.sipExtension.delete({ where: { id: existing.extension.id } });
        }
      } else if (typeof dto.extensionNumber === 'string') {
        const sipUser = `${existing.tenant.slug}-${dto.extensionNumber}`;
        const enabled = dto.extensionEnabled ?? existing.extension?.enabled ?? true;
        await tx.$executeRaw`SAVEPOINT upsert_ext_sp`;
        try {
          if (existing.extension) {
            await tx.sipExtension.update({
              where: { id: existing.extension.id },
              data: { extensionNumber: dto.extensionNumber, sipUser, enabled },
            });
          } else {
            await tx.sipExtension.create({
              data: {
                tenantId: actor.tenantId,
                userId: existing.id,
                extensionNumber: dto.extensionNumber,
                tenantSlug: existing.tenant.slug,
                sipUser,
                enabled,
              },
            });
          }
          await tx.$executeRaw`RELEASE SAVEPOINT upsert_ext_sp`;
        } catch (err) {
          if (isUniqueViolation(err)) {
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT upsert_ext_sp`;
            throw new ConflictException({ error: 'conflict' });
          }
          throw err;
        }
      } else if (dto.extensionEnabled !== undefined && existing.extension) {
        await tx.sipExtension.update({
          where: { id: existing.extension.id },
          data: { enabled: dto.extensionEnabled },
        });
      }

      const extensionMoved =
        dto.extensionNumber !== undefined && dto.extensionNumber !== (existing.extension?.extensionNumber ?? null);
      // An extension move too: the open sockets sit in the room of the OLD extension, which may get a new owner.
      const mustRevokeSessions =
        dto.status === 'SUSPENDED' ||
        (dto.role !== undefined && dto.role !== existing.role) ||
        (extensionMoved && existing.extension !== null);

      const mustRevokeSip =
        oldSipUser !== null &&
        (dto.status === 'SUSPENDED' ||
          dto.extensionNumber === null ||
          (dto.extensionNumber !== undefined && dto.extensionNumber !== existing.extension?.extensionNumber) ||
          dto.extensionEnabled === false);

      let revokedSessionIds: string[] = [];
      if (mustRevokeSessions) {
        const reason = dto.status === 'SUSPENDED' ? SessionRevokeReason.USER_DISABLED : SessionRevokeReason.ADMIN;
        const rows = await tx.$queryRaw<Array<{ id: string }>>`
          UPDATE auth_sessions
          SET revoked_at = now(), revoke_reason = ${reason}::"SessionRevokeReason"
          WHERE user_id = ${existing.id}::uuid AND revoked_at IS NULL
          RETURNING id::text AS id
        `;
        revokedSessionIds = rows.map((r) => r.id);
      }

      // Inside the transaction: if Redis is down everything rolls back and the same request can simply be retried.
      // (A cutoff written by a transaction that then fails only makes the softphone fetch fresh credentials.)
      if (mustRevokeSip && oldSipUser !== null) await this.sipRevoker.revoke(oldSipUser);

      const updated = await tx.user.findUniqueOrThrow({
        where: { id: rawTargetId },
        select: userSelect,
      });

      return {
        record: toRecord(updated),
        tenantId: actor.tenantId,
        userId: existing.id,
        revokedSessionIds,
        revokeReason: dto.status === 'SUSPENDED' ? SessionRevokeReason.USER_DISABLED : SessionRevokeReason.ADMIN,
      };
    });

    const at = new Date();
    for (const sessionId of result.revokedSessionIds) {
      this.sessionEvents.publish({
        type: 'session.revoked',
        tenantId: result.tenantId,
        sessionId,
        userId: result.userId,
        reason: result.revokeReason,
        at,
      });
    }

    return result.record;
  }
}
