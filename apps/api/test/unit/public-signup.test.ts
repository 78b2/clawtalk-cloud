// Self-serve signup: validation, honeypot, rate limit, slug rules, and the duplicate-email answer.
import { describe, expect, it, vi } from 'vitest';
import { ConflictException, BadRequestException, HttpException } from '@nestjs/common';
import { PublicSignupService, signupSchema, uniqueConstraint, workspaceSlug } from '../../src/modules/public-signup/public-signup.service.js';
import { limitReached, PLAN_LIMITS, SELF_SERVE_PLAN_IDS, TRIAL_DAYS } from '../../src/modules/billing/plan-limits.js';

const VALID = {
  companyName: 'Acme Support Co',
  firstName: 'Sara',
  lastName: 'Ali',
  email: 'Sara@Acme.example',
  password: 'correct horse battery',
  planId: 'starter',
  acceptTerms: true,
};

function build(opts: { allowed?: boolean; txError?: unknown } = {}) {
  const executeRaw = vi.fn(async (..._args: unknown[]) => 1);
  const tx = { $executeRaw: executeRaw };
  const transaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
    if (opts.txError) throw opts.txError;
    return fn(tx);
  });
  const prisma = { $transaction: transaction } as never;
  const limiter = { consume: vi.fn(async (..._a: unknown[]) => ({ allowed: opts.allowed ?? true })) } as never;
  const hasher = { hash: vi.fn(async (_p: string) => '$argon2id$stub') };
  return { service: new PublicSignupService(prisma, limiter, hasher as never), executeRaw, transaction, hasher };
}

describe('signup schema', () => {
  it('accepts a complete starter signup', () => {
    expect(signupSchema.safeParse(VALID).success).toBe(true);
  });
  it('refuses enterprise (sales-led) and a missing terms acceptance', () => {
    expect(signupSchema.safeParse({ ...VALID, planId: 'enterprise' }).success).toBe(false);
    expect(signupSchema.safeParse({ ...VALID, acceptTerms: false }).success).toBe(false);
  });
  it('refuses a password under 12 characters', () => {
    expect(signupSchema.safeParse({ ...VALID, password: 'short' }).success).toBe(false);
  });
  it('lists only self-serve plans', () => {
    expect([...SELF_SERVE_PLAN_IDS]).toEqual(['starter', 'business']);
  });
});

describe('workspaceSlug', () => {
  it('produces 3 to 20 lowercase letters and digits', () => {
    for (const name of ['Acme Support Co', '!!', 'شركة', 'A very very very long company name indeed']) {
      const slug = workspaceSlug(name);
      expect(slug).toMatch(/^[a-z0-9]{3,20}$/);
    }
  });
  it('uses a random suffix, so two signups with one name differ', () => {
    expect(workspaceSlug('Acme')).not.toBe(workspaceSlug('Acme'));
  });
});

describe('uniqueConstraint', () => {
  it('reads the constraint name from the driver error', () => {
    const err = { meta: { driverAdapterError: { cause: { originalCode: '23505', constraint: 'users_email_key' } } } };
    expect(uniqueConstraint(err)).toBe('users_email_key');
  });
  it('returns null for non-unique errors', () => {
    expect(uniqueConstraint(new Error('boom'))).toBeNull();
  });
});

describe('PublicSignupService.signup', () => {
  it('creates the workspace through the database function on a trial', async () => {
    const { service, executeRaw, hasher } = build();
    const receipt = await service.signup('203.0.113.9', VALID);
    expect(receipt.status).toBe('created');
    expect(receipt.planId).toBe('starter');
    expect(hasher.hash).toHaveBeenCalledWith(VALID.password);
    expect(executeRaw).toHaveBeenCalledOnce();
    const strings = (executeRaw.mock.calls[0] as unknown as unknown[])[0] as unknown as string[];
    expect(strings.join('?')).toContain('public_create_workspace');
    const trial = new Date(receipt.trialEndsAt).getTime() - Date.now();
    expect(trial).toBeGreaterThan((TRIAL_DAYS - 1) * 86_400_000);
  });

  it('answers 429 when the per-IP signup limit is exhausted, and writes nothing', async () => {
    const { service, transaction } = build({ allowed: false });
    await expect(service.signup('203.0.113.10', VALID)).rejects.toBeInstanceOf(HttpException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('rejects an invalid body with bad_request before any write', async () => {
    const { service, transaction } = build();
    await expect(service.signup('203.0.113.11', { ...VALID, email: 'nope' })).rejects.toBeInstanceOf(BadRequestException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('returns the normal receipt for a filled honeypot, with no write and no password hash', async () => {
    const { service, transaction, hasher } = build();
    const receipt = await service.signup('203.0.113.12', { ...VALID, website: 'http://spam.example' });
    expect(receipt.status).toBe('created');
    expect(transaction).not.toHaveBeenCalled();
    expect(hasher.hash).not.toHaveBeenCalled();
  });

  it('answers 409 email_taken when the email already exists', async () => {
    const { service } = build({
      txError: { meta: { driverAdapterError: { cause: { originalCode: '23505', constraint: 'users_email_key' } } } },
    });
    await expect(service.signup('203.0.113.13', VALID)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('plan limits', () => {
  it('match the public pricing page (starter 5/2, business 25/10, enterprise unlimited)', () => {
    expect(PLAN_LIMITS.starter).toEqual({ maxSeats: 5, maxNumbers: 2 });
    expect(PLAN_LIMITS.business).toEqual({ maxSeats: 25, maxNumbers: 10 });
    expect(PLAN_LIMITS.enterprise).toEqual({ maxSeats: null, maxNumbers: null });
  });
  it('reaches the limit at equality and never for a null limit', () => {
    expect(limitReached(4, 5)).toBe(false);
    expect(limitReached(5, 5)).toBe(true);
    expect(limitReached(10_000, null)).toBe(false);
  });
});
