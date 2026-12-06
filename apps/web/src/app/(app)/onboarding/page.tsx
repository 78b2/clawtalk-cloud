'use client';

// Setup checklist for a new workspace (sprint 13). Every step reads real data and links to the page that does the work.
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { UserRole } from '@azidtalk/shared-types';
import { CheckCircle2, Circle } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { describeApiError } from '../../../lib/api/errors';
import type { MessagingChannelStatus, SubscriptionSummary } from '../../../lib/api/client';

interface Progress {
  subscription: SubscriptionSummary | null;
  numbers: number;
  users: number;
  flows: number;
  channels: MessagingChannelStatus | null;
}

interface Step {
  key: string;
  title: string;
  detail: string;
  done: boolean;
  href: string;
  cta: string;
}

function buildSteps(p: Progress): Step[] {
  const wa = p.channels?.whatsapp;
  return [
    {
      key: 'plan',
      title: 'Choose a plan',
      detail: p.subscription?.planId ? `${p.subscription.planId} plan, status: ${p.subscription.status ?? 'unknown'}` : 'No plan on this workspace yet.',
      done: Boolean(p.subscription?.planId),
      href: '/billing',
      cta: 'View plan',
    },
    {
      key: 'number',
      title: 'Add a phone number',
      detail: p.numbers > 0 ? `${p.numbers} number(s) on this workspace.` : 'Order a number or import one you already own.',
      done: p.numbers > 0,
      href: '/numbers',
      cta: 'Open number shop',
    },
    {
      key: 'team',
      title: 'Invite your team',
      detail: p.users > 1 ? `${p.users} users on this workspace.` : 'Only you so far. Invite agents and supervisors.',
      done: p.users > 1,
      href: '/team',
      cta: 'Manage users',
    },
    {
      key: 'flow',
      title: 'Build a call flow',
      detail: p.flows > 0 ? `${p.flows} call flow(s) created.` : 'Decide where incoming calls go: greeting, menu, ring group.',
      done: p.flows > 0,
      href: '/flows',
      cta: 'Open call flows',
    },
    {
      key: 'whatsapp',
      title: 'Connect WhatsApp (optional)',
      detail: !wa
        ? 'Checking channel status…'
        : wa.configured
          ? 'WhatsApp is configured on the server.'
          : wa.provider === 'disabled'
            ? 'Not enabled. The server administrator sets MESSAGING_WHATSAPP_PROVIDER=meta, then the Meta credentials.'
            : `Missing server settings: ${wa.missing.join(', ')}. Your server administrator adds them; nothing is typed in the browser.`,
      done: Boolean(wa?.configured),
      href: '/inbox',
      cta: 'Open inbox',
    },
  ];
}

export default function OnboardingPage() {
  const { user } = useAuth();
  const { apiClient } = useSoftphone();
  const isAdmin = user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      isAdmin ? apiClient.billingSubscription() : Promise.resolve(null),
      apiClient.listNumbers(),
      apiClient.listUsers(),
      apiClient.listCallFlows(),
      isAdmin ? apiClient.messagingChannels() : Promise.resolve(null),
    ])
      .then(([subscription, numbers, users, flows, channels]) => {
        if (!cancelled) setProgress({ subscription, numbers: numbers.length, users: users.length, flows: flows.length, channels });
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(describeApiError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, isAdmin]);

  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!progress) return <div className="surface-card h-64 animate-pulse rounded-2xl" aria-busy="true" />;

  const steps = buildSteps(progress);
  const doneCount = steps.filter((s) => s.done).length;

  return (
    <section className="space-y-6">
      <header className="surface-card rounded-2xl p-5">
        <h1 className="text-xl font-semibold tracking-tight">Setup checklist</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {doneCount} of {steps.length} steps done. The required steps are a plan, a number, a team and a call flow.
        </p>
      </header>
      <ol className="space-y-3">
        {steps.map((step) => (
          <li key={step.key} className="surface-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
            <div className="flex items-start gap-3">
              {step.done ? (
                <CheckCircle2 className="mt-0.5 size-5 text-emerald-600" aria-label="done" />
              ) : (
                <Circle className="mt-0.5 size-5 text-muted-foreground" aria-label="not done" />
              )}
              <div>
                <h2 className="text-base font-semibold">{step.title}</h2>
                <p className="text-sm text-muted-foreground">{step.detail}</p>
              </div>
            </div>
            <Link href={step.href} className="rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-accent">
              {step.cta}
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}
