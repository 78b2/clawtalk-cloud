import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { UserRole } from '@azidtalk/shared-types';
import type { Request } from 'express';
import { SessionLiveness } from '../../common/contracts/session-liveness.js';
import { hasMinimumRole } from '../../common/rbac/roles.js';
import { TenantContext } from '../../common/tenant-context/tenant-context.js';
import { PrismaService } from '../../database/prisma.service.js';
import { AccessTokenVerifier, type VerifiedAccessToken } from './access-token.verifier.js';
import { IS_PUBLIC_KEY } from './public.decorator.js';
import { ROLES_KEY } from './roles.decorator.js';

export type AuthenticatedRequest = Request & { user?: VerifiedAccessToken };

function extractBearer(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  const parts = header.split(' ');
  if (parts.length !== 2) return null;
  const [scheme, token] = parts;
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return token;
}

/** D14: ACTIVE/DELINQUENT tenants and ACTIVE users only. */
function isAccountEnabled(userStatus: string, tenantStatus: string): boolean {
  return userStatus === 'ACTIVE' && (tenantStatus === 'ACTIVE' || tenantStatus === 'DELINQUENT');
}

/**
 * Single global HTTP guard (spec 21 D17, D18, L1). Skips `@Public()` routes. Otherwise:
 * 1. verifies the HS256 `typ:'access'` bearer token and binds `TenantContext` once from it;
 * 2. in ONE tenant transaction (one query, `SessionLiveness.liveSessionUser`): the token's session is live and
 *    belongs to `sub`, else 401 `unauthorized`; the user and tenant are enabled (D14), else 403 `account_disabled`;
 * 3. enforces `@Roles(minRole)` against the role stored in the DATABASE (a demotion applies at once, not after the
 *    15 min token), else 403. `req.user.role` is that database role.
 * Handlers that must not race a logout (`/telephony/credentials`) still re-check `isLive` inside their own
 * transaction; both checks answer with the same codes. The `/realtime` gateway does not run this guard (it has no
 * message handlers); its handshake does the equivalent check itself.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(AccessTokenVerifier) private readonly verifier: AccessTokenVerifier,
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(TenantContext) private readonly tenantContext: TenantContext,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SessionLiveness) private readonly sessionLiveness: SessionLiveness,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = extractBearer(req.headers.authorization);
    if (!token) throw new UnauthorizedException();

    const claims = await this.verifier.verify(token);
    this.tenantContext.bind(claims.tenantId);

    const current = await this.prisma.forCurrentTenant((tx) => this.sessionLiveness.liveSessionUser(tx, claims.sid, claims.sub));
    if (!current) throw new UnauthorizedException({ error: 'unauthorized' });
    if (!isAccountEnabled(current.userStatus, current.tenantStatus)) {
      throw new ForbiddenException({ error: 'account_disabled' });
    }

    const user: VerifiedAccessToken = { ...claims, role: current.role };
    req.user = user;

    const minRole = this.reflector.getAllAndOverride<UserRole | undefined>(ROLES_KEY, targets);
    if (minRole !== undefined && !hasMinimumRole(user.role, minRole)) {
      throw new ForbiddenException();
    }
    return true;
  }
}
