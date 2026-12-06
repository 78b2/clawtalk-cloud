// Public plan definitions shown on /pricing. Limits here are the product rules; the API enforces the same numbers
// (see apps/api/src/modules/billing/plan-limits.ts). `priceUsdMonthly` stays null until the owner sets prices:
// the site never shows a made-up price.

export interface PlanDefinition {
  readonly id: 'starter' | 'business' | 'enterprise';
  readonly name: string;
  readonly summary: string;
  readonly maxSeats: number | null;
  readonly maxNumbers: number | null;
  readonly priceUsdMonthly: number | null;
  readonly highlights: readonly string[];
  readonly ctaLabel: string;
}

export const PLANS: readonly PlanDefinition[] = [
  {
    id: 'starter',
    name: 'Starter',
    summary: 'A small team with one or two phone numbers.',
    maxSeats: 5,
    maxNumbers: 2,
    priceUsdMonthly: null,
    highlights: ['Up to 5 agent seats', 'Up to 2 phone numbers', 'Visual IVR flows', 'Ring groups and voicemail', 'Live wallboard'],
    ctaLabel: 'Start with Starter',
  },
  {
    id: 'business',
    name: 'Business',
    summary: 'Growing support teams with outbound campaigns.',
    maxSeats: 25,
    maxNumbers: 10,
    priceUsdMonthly: null,
    highlights: [
      'Up to 25 agent seats',
      'Up to 10 phone numbers',
      'Everything in Starter',
      'Power dialer campaigns',
      'Supervisor listen, whisper and barge',
      'Reports and audit log',
    ],
    ctaLabel: 'Start with Business',
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    summary: 'Large operations that need custom limits and onboarding.',
    maxSeats: null,
    maxNumbers: null,
    priceUsdMonthly: null,
    highlights: ['Custom seat and number limits', 'Everything in Business', 'Onboarding by our team', 'Priority support'],
    ctaLabel: 'Talk to sales',
  },
] as const;
