import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, HttpException, Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { RATE_LIMIT_RULES, RateLimiter } from '../../common/contracts/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import { PasswordHasher } from '../auth/password-hasher.js';
import { PLAN_LIMITS, SELF_SERVE_PLAN_IDS, TRIAL_DAYS } from '../billing/plan-limits.js';

/** Self-serve signup. Enterprise goes through the contact form. `website` is a honeypot; `acceptTerms` is recorded consent. */
export const signupSchema = z.strictObject({
  companyName: z.string().trim().min(2).max(120),
  firstName: z.string().trim().min(1).max(64),
  lastName: z.string().trim().min(1).max(64),
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(12).max(128),
  planId: z.enum(SELF_SERVE_PLAN_IDS),
  acceptTerms: z.literal(true),
  website: z.string().max(200).optional(),
});

export interface SignupReceipt {
  readonly status: 'created';
  readonly workspaceSlug: string;
  readonly planId: string;
  readonly trialEndsAt: string;
}

const SLUG_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

/** Workspace slug: 3 to 20 lowercase letters and digits, derived from the company name plus a random suffix. */
export function workspaceSlug(companyName: string): string {
  const base = companyName.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 14);
  const prefix = base.length >= 2 ? base : 'ws';
  const suffix = Array.from(randomBytes(6), (b) => SLUG_ALPHABET[b % SLUG_ALPHABET.length]).join('');
  return `${prefix}${suffix}`.slice(0, 20);
}

/** The unique constraint a failed insert hit, from the driver error. Null when the error is not a unique violation. */
export function uniqueConstraint(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as {
    code?: unknown;
    message?: unknown;
    meta?: { driverAdapterError?: { cause?: { originalCode?: unknown; constraint?: unknown } } };
  };
  const cause = e.meta?.driverAdapterError?.cause;
  const isUnique = e.code === 'P2002' || e.code === '23505' || cause?.originalCode === '23505';
  if (!isUnique) return null;
  if (typeof cause?.constraint === 'string') return cause.constraint;
  const message = typeof e.message === 'string' ? e.message : '';
  return /(users_email_key|tenants_slug_key)/.exec(message)?.[1] ?? 'unknown';
}

@Injectable()
export class PublicSignupService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
  ) {}

  /**
   * Creates a workspace on a trial: one tenant, its first administrator and a 14-day subscription. Creation runs in one
   * database function so the tenant, user and subscription either all exist or none do.
   */
  async signup(ip: string, body: unknown): Promise<SignupReceipt> {
    const ipHash = createHash('sha256').update(ip).digest('hex');
    const limit = await this.limiter.consume(RATE_LIMIT_RULES.signupPerIp, ipHash);
    if (!limit.allowed) throw new HttpException({ error: 'rate_limited' }, 429);

    const parsed = signupSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
    const d = parsed.data;

    const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
    if (d.website) {
      // Honeypot: the same answer a real signup gets, with nothing stored and no password hashed.
      return { status: 'created', workspaceSlug: 'ws-received', planId: d.planId, trialEndsAt: trialEndsAt.toISOString() };
    }

    const passwordHash = await this.hasher.hash(d.password);
    const limits = PLAN_LIMITS[d.planId];

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const tenantId = randomUUID();
      const userId = randomUUID();
      const slug = workspaceSlug(d.companyName);
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT public_create_workspace(
            ${tenantId}::uuid, ${slug}::text, ${d.companyName}::text, ${userId}::uuid, ${d.email}::text,
            ${passwordHash}::text, ${d.firstName}::text, ${d.lastName}::text, ${d.planId}::text,
            ${limits.maxSeats}::integer, ${limits.maxNumbers}::integer, ${trialEndsAt}::timestamptz)`;
        });
        return { status: 'created', workspaceSlug: slug, planId: d.planId, trialEndsAt: trialEndsAt.toISOString() };
      } catch (err) {
        const constraint = uniqueConstraint(err);
        if (constraint === 'users_email_key') throw new ConflictException({ error: 'email_taken' });
        if (constraint === 'tenants_slug_key') continue; // rare: retry with a new random suffix
        throw err;
      }
    }
    throw new ConflictException({ error: 'workspace_taken' });
  }
}
