import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@azidtalk/shared-types';
import { z } from 'zod';
import { type TenantId, tenantIdSchema } from '../../database/tenant-id.js';

/** Verified access token identity bound to `req.user` and `TenantContext` (spec 21 D8). */
export interface VerifiedAccessToken {
  sub: string;
  tenantId: TenantId;
  role: UserRole;
  sid: string;
}

const accessClaimsSchema = z.object({
  sub: z.string().uuid(),
  tenantId: tenantIdSchema,
  role: z.enum(UserRole),
  sid: z.string().uuid(),
  typ: z.literal('access'),
  exp: z.number(),
});

/**
 * Verifies HS256 access JWTs carrying `typ: 'access'` and `sid` (spec 21 D8, L9).
 * Shared by HTTP `AuthGuard` and WebSocket `/realtime` authentication.
 */
@Injectable()
export class AccessTokenVerifier {
  constructor(@Inject(JwtService) private readonly jwt: JwtService) {}

  async verify(token: string): Promise<VerifiedAccessToken> {
    const { user } = await this.verifyWithMeta(token);
    return user;
  }

  async verifyWithMeta(token: string): Promise<{ user: VerifiedAccessToken; exp: number }> {
    let payload: unknown;
    try {
      payload = await this.jwt.verifyAsync(token, { algorithms: ['HS256'] });
    } catch {
      throw new UnauthorizedException();
    }
    const parsed = accessClaimsSchema.safeParse(payload);
    if (!parsed.success) {
      throw new UnauthorizedException();
    }
    const { sub, tenantId, role, sid, exp } = parsed.data;
    return { user: { sub, tenantId, role, sid }, exp };
  }
}
