'use client';

// Plan, limits and status of the workspace (sprint 13). Read-only: plan changes and payment are not in the product yet.
import { useEffect, useState } from 'react';
import { CreditCard } from 'lucide-react';
import { useSoftphone } from '../softphone/softphone-context';
import { describeApiError } from '../../lib/api/errors';
import type { SubscriptionSummary } from '../../lib/api/client';

const PLAN_NAMES: Record<string, string> = { starter: 'Starter', business: 'Business', enterprise: 'Enterprise' };

function usageLabel(used: number, max: number | null): string {
  return max === null ? `${used} of unlimited` : `${used} of ${max}`;
}

function statusText(status: SubscriptionSummary['status']): { label: string; tone: string } {
  switch (status) {
    case 'TRIALING':
      return { label: 'Free trial', tone: 'text-sky-600 dark:text-sky-300' };
    case 'ACTIVE':
      return { label: 'Active', tone: 'text-emerald-600 dark:text-emerald-300' };
    case 'PAST_DUE':
      return { label: 'Suspended for non-payment', tone: 'text-destructive' };
    case 'CANCELED':
      return { label: 'Canceled', tone: 'text-muted-foreground' };
    default:
      return { label: 'Internal workspace, no plan limits', tone: 'text-muted-foreground' };
  }
}

export function SubscriptionCard() {
  const { apiClient } = useSoftphone();
  const [sub, setSub] = useState<SubscriptionSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiClient
      .billingSubscription()
      .then((s) => {
        if (!cancelled) setSub(s);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(describeApiError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient]);

  if (error) {
    return <p role="alert" className="text-sm text-destructive">{error}</p>;
  }
  if (!sub) {
    return <div className="surface-card h-28 animate-pulse rounded-2xl" aria-busy="true" />;
  }

  const status = statusText(sub.status);
  return (
    <section aria-labelledby="plan-heading" className="surface-card space-y-4 rounded-2xl p-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <CreditCard className="size-5 text-primary" aria-hidden="true" />
          <div>
            <h2 id="plan-heading" className="text-base font-semibold">
              {sub.planId ? `${PLAN_NAMES[sub.planId]} plan` : 'No plan'}
            </h2>
            <p className={`text-sm font-medium ${status.tone}`}>{status.label}</p>
          </div>
        </div>
        {sub.status === 'TRIALING' && sub.trialEndsAt ? (
          <p className="text-xs text-muted-foreground">Trial ends {new Date(sub.trialEndsAt).toLocaleDateString()}</p>
        ) : null}
      </header>
      <dl className="grid gap-4 sm:grid-cols-2">
        <div>
          <dt className="text-xs font-semibold text-muted-foreground">Agent seats</dt>
          <dd className="mt-1 text-lg font-bold tabular-nums">{usageLabel(sub.seatsUsed, sub.maxSeats)}</dd>
        </div>
        <div>
          <dt className="text-xs font-semibold text-muted-foreground">Phone numbers</dt>
          <dd className="mt-1 text-lg font-bold tabular-nums">{usageLabel(sub.numbersUsed, sub.maxNumbers)}</dd>
        </div>
      </dl>
      {sub.status === 'PAST_DUE' ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">
          This workspace is suspended because the trial ended without payment. Calls and sign-in are blocked until the
          plan is paid. Payment is not connected to the product yet, so contact sales to restore access.
        </p>
      ) : null}
    </section>
  );
}
