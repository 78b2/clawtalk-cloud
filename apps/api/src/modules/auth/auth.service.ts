import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  type OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  type AuthSessionResponse,
  type AuthUser,
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  type SessionRevokeReason,
  type UserRole,
} from '@azidtalk/shared-types';
import { z } from 'zod';
import {
  RATE_LIMIT_RULES,
  RateLimiter,
  type RateLimitSlot,
  SessionEventsBus,
  SipRevoker,
} from '../../common/contracts/index.js';
import type { Env } from '../../config/env.schema.js';
import { PrismaService } from '../../database/prisma.service.js';
import { type TenantId, parseTenantId } from '../../database/tenant-id.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { PasswordHasher } from './password-hasher.js';
import { decideRefresh, generateRefreshToken, parseRefreshToken } from './refresh-token.js';

const SESSION_ABSOLUTE_MS = 24 * 60 * 60 * 1000;
const REFRESH_IDLE_MS = 12 * 60 * 60 * 1000;

const loginBodySchema = z.object({
  email: z.string().trim().min(3).max(255).toLowerCase(),
  password: z.string().min(1).max(1024),
});

interface LoginLookupRow {
  user_id: string;
  tenant_id: string;
  tenant_slug: string;
  password_hash: string | null;
  role: UserRole;
  user_status: string;
  tenant_status: string;
}

interface RefreshTokenRow {
  id: string;
  session_id: string;
  expires_at: Date;
  used_at: Date | null;
  replaced_by: string | null;
}

interface AuthSessionRow {
  id: string;
  user_id: string;
  revoked_at: Date | null;
  absolute_expires_at: Date;
}

export interface LoginResult {
  body: AuthSessionResponse;
  cookieHeader: string;
}

export interface RefreshResult {
  body: AuthSessionResponse;
  cookieHeader: string;
}

export class InvalidSessionError extends UnauthorizedException {
  constructor(readonly clearCookieHeader: string) {
    super({ error: 'invalid_session' });
  }
}

export class AccountDisabledWithClearError extends ForbiddenException {
  constructor(readonly clearCookieHeader: string) {
    super({ error: 'account_disabled' });
  }
}

/** Refresh reuse revoked the session, but the SIP revoke failed: 503, and the cookie is still cleared. */
export class RevocationIncompleteError extends ServiceUnavailableException {
  constructor(
    readonly clearCookieHeader: string,
    cause: unknown,
  ) {
    super({ error: 'unavailable' }, { cause });
  }
}

export class RateLimitExceededError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('rate_limited');
    this.name = 'RateLimitExceededError';
  }
}

function isTenantAllowedForAuth(status: string): boolean {
  return status === 'ACTIVE' || status === 'DELINQUENT';
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(rawVal);
    } catch {
      out[name] = rawVal;
    }
  }
  return out;
}

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  private readonly emailHmacKey: Buffer;
  private readonly cookieSecure: boolean;
  private dummyHashPromise: Promise<string> | undefined;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(JwtService) private readonly jwt: JwtService,
    @Inject(ConfigService) config: ConfigService<Env, true>,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
    @Inject(SipRevoker) private readonly sipRevoker: SipRevoker,
    @Inject(RateLimiter) private readonly rateLimiter: RateLimiter,
    @Inject(SessionEventsBus) private readonly sessionEvents: SessionEventsBus,
  ) {
    this.emailHmacKey = Buffer.from(
      hkdfSync('sha256', config.get('JWT_SECRET', { infer: true }), 'azidtalk-auth-v1', 'email-hmac', 32),
    );
    this.cookieSecure = config.get('AUTH_COOKIE_SECURE', { infer: true }) === 'true';
  }

  async onModuleInit(): Promise<void> {
    await this.getDummyHash();
  }

  private getDummyHash(): Promise<string> {
    this.dummyHashPromise ??= this.hasher.hash(randomBytes(32).toString('base64url'));
    return this.dummyHashPromise;
  }

  /** Best effort: if Redis fails here the pending slot stays counted as a failure (fails safe), and is logged. */
  private async releaseFailureSlots(slots: readonly RateLimitSlot[]): Promise<void> {
    try {
      await this.rateLimiter.releaseFailure(slots);
    } catch {
      this.logger.warn(JSON.stringify({ event: 'auth.rate_limit_release_failed' }));
    }
  }

  private hashEmail(normalizedEmail: string): string {
    return createHmac('sha256', this.emailHmacKey).update(normalizedEmail).digest('hex');
  }

  buildRefreshCookie(value: string, maxAgeSeconds: number): string {
    const parts = [
      `${REFRESH_COOKIE_NAME}=${value}`,
      'HttpOnly',
      ...(this.cookieSecure ? ['Secure'] : []),
      'SameSite=Strict',
      `Path=${REFRESH_COOKIE_PATH}`,
      `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    ];
    return parts.join('; ');
  }

  buildClearCookie(): string {
    return this.buildRefreshCookie('', 0);
  }

  private async signAccessToken(claims: {
    sub: string;
    tenantId: TenantId;
    role: UserRole;
    sid: string;
  }): Promise<{ accessToken: string; accessTokenExpiresAt: string }> {
    const accessToken = await this.jwt.signAsync({ ...claims, typ: 'access' });
    const decoded = this.jwt.decode<{ exp?: number }>(accessToken);
    const expMs = typeof decoded?.exp === 'number' ? decoded.exp * 1000 : Date.now() + 15 * 60 * 1000;
    return { accessToken, accessTokenExpiresAt: new Date(expMs).toISOString() };
  }

  private async loadAuthUser(tx: Prisma.TransactionClient, userId: string, tenantId: TenantId, tenantSlug: string): Promise<AuthUser | null> {
    const row = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        firstName: true,
        lastName: true,
        extension: { select: { extensionNumber: true, enabled: true } },
      },
    });
    if (!row) return null;
    return {
      id: row.id,
      tenantId,
      tenantSlug,
      role: row.role,
      firstName: row.firstName,
      lastName: row.lastName,
      extension: row.extension?.enabled ? row.extension.extensionNumber : null,
    };
  }

  async login(rawBody: unknown, clientIp: string, userAgent: string | undefined): Promise<LoginResult> {
    const parsed = loginBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ error: 'bad_request' });
    }
    const { email, password } = parsed.data;
    const emailHash = this.hashEmail(email);

    const ipDecision = await this.rateLimiter.consume(RATE_LIMIT_RULES.loginPerIp, clientIp);
    if (!ipDecision.allowed) throw new RateLimitExceededError(ipDecision.retryAfterSeconds);

    // D12 (revised, M4 + L2): both email rules count FAILURES only. One atomic Lua reserves a "pending failure" on
    // both counters before the verify (or refuses if either is full); a correct password releases it. Parallel
    // attempts therefore can't all slip past a check, and the user's own successful logins never use up the budget.
    const failureSlots = [
      { rule: RATE_LIMIT_RULES.loginFailuresPerEmailIp, key: `${emailHash}:${clientIp}` },
      { rule: RATE_LIMIT_RULES.loginPerEmail, key: emailHash },
    ] as const;
    const reservation = await this.rateLimiter.reserveFailure(failureSlots);
    if (!reservation.allowed) throw new RateLimitExceededError(reservation.retryAfterSeconds);

    let row: LoginLookupRow | undefined;
    let storedHash: string | null | undefined;
    let passwordOk: boolean;
    try {
      const rows = await this.prisma.$queryRaw<LoginLookupRow[]>`
        SELECT user_id, tenant_id, tenant_slug, password_hash, role, user_status, tenant_status
        FROM auth_login_lookup(${email})
      `;
      row = rows[0];
      // D13: exactly one full argon2id verify on every path. An unknown email, or a stored hash we cannot verify
      // (NULL for an invited user, or a foreign format), runs against the boot-time dummy, so timing is identical.
      storedHash = row?.password_hash;
      const verifiable = typeof storedHash === 'string' && this.hasher.canVerify(storedHash);
      const hashToCheck = verifiable ? storedHash! : await this.getDummyHash();
      passwordOk = (await this.hasher.verify(password, hashToCheck)) && verifiable;
    } catch (err) {
      // Not a credential failure (e.g. DB down): give the slot back, then surface the original error.
      await this.releaseFailureSlots(failureSlots);
      throw err;
    }

    if (!row || !passwordOk) {
      // The reservation stays: it IS the counted failure.
      this.logger.warn(JSON.stringify({ event: 'auth.login_failed', emailHash, ip: clientIp }));
      throw new UnauthorizedException({ error: 'invalid_credentials' });
    }
    await this.releaseFailureSlots(failureSlots);

    if (!isTenantAllowedForAuth(row.tenant_status) || row.user_status !== 'ACTIVE') {
      throw new ForbiddenException({ error: 'account_disabled' });
    }

    const tenantId = parseTenantId(row.tenant_id);
    const now = new Date();
    const absoluteExpiresAt = new Date(now.getTime() + SESSION_ABSOLUTE_MS);
    const refreshExpiresAt = new Date(Math.min(now.getTime() + REFRESH_IDLE_MS, absoluteExpiresAt.getTime()));
    const refreshToken = generateRefreshToken(tenantId);

    const created = await this.prisma.withTenant(tenantId, async (tx) => {
      if (typeof storedHash === 'string' && this.hasher.needsRehash(storedHash)) {
        const nextHash = await this.hasher.hash(password);
        await tx.user.update({ where: { id: row.user_id }, data: { passwordHash: nextHash } });
      }
      const user = await this.loadAuthUser(tx, row.user_id, tenantId, row.tenant_slug);
      if (!user) return null;

      const session = await tx.authSession.create({
        data: {
          tenantId,
          userId: row.user_id,
          absoluteExpiresAt,
          createdIp: clientIp.slice(0, 45),
          userAgent: userAgent ? userAgent.slice(0, 256) : null,
        },
        select: { id: true },
      });

      await tx.refreshToken.create({
        data: {
          tenantId,
          sessionId: session.id,
          tokenHash: new Uint8Array(refreshToken.hash),
          expiresAt: refreshExpiresAt,
        },
      });

      return { user, sessionId: session.id };
    });

    if (!created) {
      throw new UnauthorizedException({ error: 'invalid_credentials' });
    }

    const { accessToken, accessTokenExpiresAt } = await this.signAccessToken({
      sub: created.user.id,
      tenantId,
      role: created.user.role,
      sid: created.sessionId,
    });

    const maxAgeSec = Math.floor((refreshExpiresAt.getTime() - now.getTime()) / 1000);
    return {
      body: { accessToken, accessTokenExpiresAt, user: created.user },
      cookieHeader: this.buildRefreshCookie(refreshToken.raw, maxAgeSec),
    };
  }

  async refresh(cookieHeader: string | undefined, clientIp: string): Promise<RefreshResult> {
    const rl = await this.rateLimiter.consume(RATE_LIMIT_RULES.refreshPerIp, clientIp);
    if (!rl.allowed) throw new RateLimitExceededError(rl.retryAfterSeconds);

    const raw = parseCookieHeader(cookieHeader)[REFRESH_COOKIE_NAME];
    const parsed = raw ? parseRefreshToken(raw) : null;
    if (!parsed) {
      throw new InvalidSessionError(this.buildClearCookie());
    }

    const tokenHashBytes = Buffer.from(parsed.hash);

    type TxOutcome =
      | { kind: 'invalid' }
      | { kind: 'race' }
      | { kind: 'reuse'; now: Date; tenantId: TenantId; sessionId: string; userId: string; sipUser: string | null }
      | { kind: 'disabled'; now: Date; tenantId: TenantId; sessionId: string; userId: string; sipUser: string | null }
      | { kind: 'ok'; sessionId: string; user: AuthUser; nextRaw: string; maxAgeSec: number };

    // The cookie's tenant id is only a lookup hint (D9): the token is found by hash under RLS for that tenant,
    // so a forged hint finds nothing.
    const outcome = await this.prisma.withTenant<TxOutcome>(parsed.tenantId, async (tx) => {
      const rtRows = await tx.$queryRaw<RefreshTokenRow[]>`
        SELECT id, session_id, expires_at, used_at, replaced_by
        FROM refresh_tokens
        WHERE token_hash = ${tokenHashBytes}
        FOR UPDATE
      `;
      const rt = rtRows[0];
      if (!rt) return { kind: 'invalid' };
      // Read the clock only AFTER the row lock: a concurrent refresh of the same token waits here, and its
      // used_at must not look like it is in our future (that would turn a two-tab race into "reuse", D10).
      const now = new Date();

      const sessRows = await tx.$queryRaw<AuthSessionRow[]>`
        SELECT id, user_id, revoked_at, absolute_expires_at
        FROM auth_sessions
        WHERE id = ${rt.session_id}::uuid
        FOR UPDATE
      `;
      const sess = sessRows[0];
      if (!sess) return { kind: 'invalid' };

      let successorUsedAt: Date | null = null;
      if (rt.replaced_by !== null) {
        const succ = await tx.refreshToken.findUnique({
          where: { id: rt.replaced_by },
          select: { usedAt: true },
        });
        successorUsedAt = succ?.usedAt ?? null;
      }

      const decision = decideRefresh(
        {
          expiresAt: rt.expires_at,
          usedAt: rt.used_at,
          replacedBy: rt.replaced_by,
          successorUsedAt,
          sessionRevokedAt: sess.revoked_at,
          sessionAbsoluteExpiresAt: sess.absolute_expires_at,
        },
        now,
      );

      if (decision === 'invalid') return { kind: 'invalid' };
      if (decision === 'race') return { kind: 'race' };

      const userRow = await tx.user.findUnique({
        where: { id: sess.user_id },
        select: {
          id: true,
          role: true,
          status: true,
          firstName: true,
          lastName: true,
          tenant: { select: { slug: true, status: true } },
          extension: { select: { sipUser: true, extensionNumber: true, enabled: true } },
        },
      });
      if (!userRow) return { kind: 'invalid' };

      const revokeSession = async (reason: SessionRevokeReason): Promise<void> => {
        await tx.$executeRaw`
          UPDATE auth_sessions
          SET revoked_at = ${now}, revoke_reason = ${reason}::"SessionRevokeReason"
          WHERE id = ${sess.id}::uuid AND revoked_at IS NULL
        `;
      };

      if (decision === 'reuse') {
        await revokeSession('REFRESH_REUSE');
        return {
          kind: 'reuse',
          now,
          tenantId: parsed.tenantId,
          sessionId: sess.id,
          userId: userRow.id,
          sipUser: userRow.extension?.sipUser ?? null,
        };
      }

      if (!isTenantAllowedForAuth(userRow.tenant.status) || userRow.status !== 'ACTIVE') {
        await revokeSession('USER_DISABLED');
        return {
          kind: 'disabled',
          now,
          tenantId: parsed.tenantId,
          sessionId: sess.id,
          userId: userRow.id,
          sipUser: userRow.extension?.sipUser ?? null,
        };
      }

      const nextRefresh = generateRefreshToken(parsed.tenantId);
      const nextExpiresAt = new Date(Math.min(now.getTime() + REFRESH_IDLE_MS, sess.absolute_expires_at.getTime()));
      const succRow = await tx.refreshToken.create({
        data: {
          tenantId: parsed.tenantId,
          sessionId: sess.id,
          tokenHash: new Uint8Array(nextRefresh.hash),
          expiresAt: nextExpiresAt,
        },
        select: { id: true },
      });

      await tx.$executeRaw`
        UPDATE refresh_tokens
        SET used_at = ${now}, replaced_by = ${succRow.id}::uuid
        WHERE id = ${rt.id}::uuid
      `;
      await tx.$executeRaw`
        UPDATE auth_sessions
        SET last_refreshed_at = ${now}
        WHERE id = ${sess.id}::uuid
      `;

      const authUser: AuthUser = {
        id: userRow.id,
        tenantId: parsed.tenantId,
        tenantSlug: userRow.tenant.slug,
        role: userRow.role,
        firstName: userRow.firstName,
        lastName: userRow.lastName,
        extension: userRow.extension?.enabled ? userRow.extension.extensionNumber : null,
      };

      return {
        kind: 'ok',
        sessionId: sess.id,
        user: authUser,
        nextRaw: nextRefresh.raw,
        maxAgeSec: Math.floor((nextExpiresAt.getTime() - now.getTime()) / 1000),
      };
    });

    if (outcome.kind === 'invalid') {
      throw new InvalidSessionError(this.buildClearCookie());
    }
    if (outcome.kind === 'race') {
      throw new ConflictException({ error: 'refresh_race' });
    }
    if (outcome.kind === 'reuse') {
      // Committed above; publish first so sockets drop even if the SIP revoke then fails.
      this.sessionEvents.publish({
        type: 'session.revoked',
        tenantId: outcome.tenantId,
        sessionId: outcome.sessionId,
        userId: outcome.userId,
        reason: 'REFRESH_REUSE',
        at: outcome.now,
      });
      this.logger.warn(JSON.stringify({ event: 'auth.refresh_reuse', sessionId: outcome.sessionId }));
      if (outcome.sipUser) {
        try {
          await this.sipRevoker.revoke(outcome.sipUser);
        } catch (err) {
          // Session is dead either way; report 503 (fail loud, like logout) but still clear the cookie.
          this.logger.error(JSON.stringify({ event: 'auth.sip_revoke_failed', sessionId: outcome.sessionId }));
          throw new RevocationIncompleteError(this.buildClearCookie(), err);
        }
      }
      throw new InvalidSessionError(this.buildClearCookie());
    }
    if (outcome.kind === 'disabled') {
      this.sessionEvents.publish({
        type: 'session.revoked',
        tenantId: outcome.tenantId,
        sessionId: outcome.sessionId,
        userId: outcome.userId,
        reason: 'USER_DISABLED',
        at: outcome.now,
      });
      // Not a D6 trigger: best effort only (the residual for a disabled account is the 1 h SIP TTL, spec 21 §12).
      if (outcome.sipUser) {
        await this.sipRevoker.revoke(outcome.sipUser).catch(() => {
          this.logger.warn(JSON.stringify({ event: 'auth.sip_revoke_failed', sessionId: outcome.sessionId }));
        });
      }
      throw new AccountDisabledWithClearError(this.buildClearCookie());
    }

    const { accessToken, accessTokenExpiresAt } = await this.signAccessToken({
      sub: outcome.user.id,
      tenantId: parsed.tenantId,
      role: outcome.user.role,
      sid: outcome.sessionId,
    });

    return {
      body: { accessToken, accessTokenExpiresAt, user: outcome.user },
      cookieHeader: this.buildRefreshCookie(outcome.nextRaw, outcome.maxAgeSec),
    };
  }

  /**
   * Idempotent. Any token of the session (including one already rotated away) identifies it, so a refresh that
   * races the logout cannot keep the session alive: the UPDATE below waits for the refresh's row lock and then
   * revokes, and everything that refresh issued belongs to the revoked session.
   * Rejects with `DependencyUnavailableError` (503) if the SIP revoke fails; the session is already revoked then.
   */
  async logout(cookieHeader: string | undefined): Promise<void> {
    const raw = parseCookieHeader(cookieHeader)[REFRESH_COOKIE_NAME];
    const parsed = raw ? parseRefreshToken(raw) : null;
    if (!parsed) return;

    const tokenHashBytes = Buffer.from(parsed.hash);
    const now = new Date();

    const revoked = await this.prisma.withTenant(parsed.tenantId, async (tx) => {
      const rt = await tx.refreshToken.findFirst({
        where: { tokenHash: tokenHashBytes },
        select: {
          session: {
            select: { id: true, userId: true, user: { select: { extension: { select: { sipUser: true } } } } },
          },
        },
      });
      if (!rt) return null;

      const updated = await tx.$executeRaw`
        UPDATE auth_sessions
        SET revoked_at = ${now}, revoke_reason = 'LOGOUT'::"SessionRevokeReason"
        WHERE id = ${rt.session.id}::uuid AND revoked_at IS NULL
      `;
      if (updated === 0) return null; // already revoked (earlier logout, reuse, or a concurrent revoke)

      return {
        sessionId: rt.session.id,
        userId: rt.session.userId,
        sipUser: rt.session.user.extension?.sipUser ?? null,
      };
    });
    if (!revoked) return;

    this.sessionEvents.publish({
      type: 'session.revoked',
      tenantId: parsed.tenantId,
      sessionId: revoked.sessionId,
      userId: revoked.userId,
      reason: 'LOGOUT',
      at: now,
    });
    if (revoked.sipUser) {
      await this.sipRevoker.revoke(revoked.sipUser);
    }
  }

  /** The global AuthGuard has already checked the live session, D14 status and role (L1). */
  async me(userId: string): Promise<{ user: AuthUser }> {
    const user = await this.prisma.forCurrentTenant(async (tx) => {
      const row = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          tenantId: true,
          role: true,
          status: true,
          firstName: true,
          lastName: true,
          tenant: { select: { slug: true, status: true } },
          extension: { select: { extensionNumber: true, enabled: true } },
        },
      });
      if (!row) {
        throw new UnauthorizedException({ error: 'unauthorized' });
      }
      if (!isTenantAllowedForAuth(row.tenant.status) || row.status !== 'ACTIVE') {
        throw new ForbiddenException({ error: 'account_disabled' });
      }
      return {
        id: row.id,
        tenantId: row.tenantId,
        tenantSlug: row.tenant.slug,
        role: row.role,
        firstName: row.firstName,
        lastName: row.lastName,
        extension: row.extension?.enabled ? row.extension.extensionNumber : null,
      };
    });
    return { user };
  }
}
