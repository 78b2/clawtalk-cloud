// Plan limits (sprint 13). These numbers match apps/web/src/lib/site/plans.ts, which the public pricing page shows.
// A tenant with no subscription row (internal or legacy tenants) has no limits.

export const PLAN_IDS = ['starter', 'business', 'enterprise'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export interface PlanLimits {
  /** Agent seats: active and invited users in the workspace. null = no limit. */
  readonly maxSeats: number | null;
  /** Phone numbers assigned to the workspace. null = no limit. */
  readonly maxNumbers: number | null;
}

export const PLAN_LIMITS: Readonly<Record<PlanId, PlanLimits>> = {
  starter: { maxSeats: 5, maxNumbers: 2 },
  business: { maxSeats: 25, maxNumbers: 10 },
  enterprise: { maxSeats: null, maxNumbers: null },
};

/** Self-serve signup offers these plans. Enterprise goes through sales (the contact form). */
export const SELF_SERVE_PLAN_IDS = ['starter', 'business'] as const satisfies readonly PlanId[];

export const TRIAL_DAYS = 14;

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === 'string' && (PLAN_IDS as readonly string[]).includes(value);
}

/** True when `current` has already reached `max`. A null limit is never reached. */
export function limitReached(current: number, max: number | null): boolean {
  return max !== null && current >= max;
}
