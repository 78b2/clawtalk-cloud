'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Button } from '../../../components/ui/button';

type Status = 'idle' | 'sending' | 'done' | 'error';

const API_URL = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000').replace(/\/+$/, '');
const PLAN_CHOICES = [
  { id: 'starter', label: 'Starter · up to 5 seats, 2 numbers' },
  { id: 'business', label: 'Business · up to 25 seats, 10 numbers' },
] as const;

const fieldClass =
  'h-10 w-full rounded-lg border border-input bg-background px-3 text-sm shadow-2xs transition focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30';

function errorText(status: number, code: string | null): string {
  if (status === 409 && code === 'email_taken') return 'An account with this email already exists. Sign in instead.';
  if (status === 429) return 'Too many sign-up attempts from your network. Please try again later.';
  if (status === 400) return 'Please check the fields. The password needs at least 12 characters.';
  return 'We could not create your workspace. Please try again later.';
}

export function SignupForm() {
  const params = useSearchParams();
  const requestedPlan = params.get('plan');
  const defaultPlan = requestedPlan === 'business' ? 'business' : 'starter';
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);
  const [slug, setSlug] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const body = {
      companyName: String(data.get('companyName') ?? ''),
      firstName: String(data.get('firstName') ?? ''),
      lastName: String(data.get('lastName') ?? ''),
      email: String(data.get('email') ?? ''),
      password: String(data.get('password') ?? ''),
      planId: String(data.get('planId') ?? 'starter'),
      acceptTerms: data.get('acceptTerms') === 'on' ? true : false,
      website: String(data.get('website') ?? ''),
    };
    setStatus('sending');
    setError(null);
    try {
      const res = await fetch(`${API_URL}/public/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(errorText(res.status, json?.error ?? null));
        setStatus('error');
        return;
      }
      const receipt = (await res.json()) as { workspaceSlug: string };
      setSlug(receipt.workspaceSlug);
      form.reset();
      setStatus('done');
    } catch {
      setError('Cannot reach the server. Check your connection and try again.');
      setStatus('error');
    }
  }

  if (status === 'done') {
    return (
      <div role="status" className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-8 text-sm">
        <p className="text-base font-semibold">Your workspace is ready.</p>
        <p className="mt-2 text-muted-foreground">
          Workspace <span className="font-mono">{slug}</span> is on a 14-day trial. Sign in with the email and password
          you chose.
        </p>
        <Link href="/login" className="mt-5 inline-flex rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          Sign in
        </Link>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="space-y-4 rounded-2xl border border-border bg-card p-6 shadow-xs" noValidate>
      <label className="block space-y-1.5 text-sm">
        <span className="font-medium">Company name *</span>
        <input name="companyName" required minLength={2} maxLength={120} autoComplete="organization" className={fieldClass} />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="space-y-1.5 text-sm">
          <span className="font-medium">First name *</span>
          <input name="firstName" required maxLength={64} autoComplete="given-name" className={fieldClass} />
        </label>
        <label className="space-y-1.5 text-sm">
          <span className="font-medium">Last name *</span>
          <input name="lastName" required maxLength={64} autoComplete="family-name" className={fieldClass} />
        </label>
      </div>
      <label className="block space-y-1.5 text-sm">
        <span className="font-medium">Work email *</span>
        <input name="email" type="email" required maxLength={254} autoComplete="email" className={fieldClass} />
      </label>
      <label className="block space-y-1.5 text-sm">
        <span className="font-medium">Password * (at least 12 characters)</span>
        <input name="password" type="password" required minLength={12} maxLength={128} autoComplete="new-password" className={fieldClass} />
      </label>
      <fieldset className="space-y-2 text-sm">
        <legend className="mb-1.5 font-medium">Plan</legend>
        {PLAN_CHOICES.map((p) => (
          <label key={p.id} className="flex items-center gap-2.5">
            <input type="radio" name="planId" value={p.id} defaultChecked={p.id === defaultPlan} className="size-4 accent-primary" />
            <span>{p.label}</span>
          </label>
        ))}
        <p className="text-xs text-muted-foreground">
          Need more seats or numbers? <Link href="/contact" className="text-primary underline-offset-4 hover:underline">Talk to sales</Link>.
        </p>
      </fieldset>
      <label className="flex items-start gap-2.5 text-sm">
        <input name="acceptTerms" type="checkbox" required className="mt-1 size-4 accent-primary" />
        <span>
          I accept the{' '}
          <Link href="/terms" className="text-primary underline-offset-4 hover:underline">Terms of Service</Link> and the{' '}
          <Link href="/privacy" className="text-primary underline-offset-4 hover:underline">Privacy Policy</Link>. *
        </span>
      </label>
      {/* Honeypot: hidden from people, filled by most bots. Never remove it. */}
      <div aria-hidden="true" className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
        <label>
          Website
          <input name="website" tabIndex={-1} autoComplete="off" />
        </label>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit" size="lg" className="w-full" disabled={status === 'sending'}>
        {status === 'sending' ? 'Creating workspace…' : 'Create workspace'}
      </Button>
    </form>
  );
}
