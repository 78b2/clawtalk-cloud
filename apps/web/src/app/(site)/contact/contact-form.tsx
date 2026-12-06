'use client';

import { useState, type FormEvent } from 'react';
import { Button } from '../../../components/ui/button';

type Status = 'idle' | 'sending' | 'sent' | 'error';

const API_URL = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000').replace(/\/+$/, '');

const fieldClass =
  'h-10 w-full rounded-lg border border-input bg-background px-3 text-sm shadow-2xs transition focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30';

function errorText(status: number): string {
  if (status === 429) return 'Too many requests from your network. Please wait a while and try again.';
  if (status === 400) return 'Please check the highlighted fields. The message needs at least 10 characters.';
  return 'We could not send your request. Please try again later.';
}

export function ContactForm() {
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const body = {
      name: String(data.get('name') ?? ''),
      company: String(data.get('company') ?? ''),
      email: String(data.get('email') ?? ''),
      phone: String(data.get('phone') ?? ''),
      message: String(data.get('message') ?? ''),
      website: String(data.get('website') ?? ''),
    };
    setStatus('sending');
    setError(null);
    try {
      const res = await fetch(`${API_URL}/public/contact`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        setError(errorText(res.status));
        setStatus('error');
        return;
      }
      form.reset();
      setStatus('sent');
    } catch {
      setError('Cannot reach the server. Check your connection and try again.');
      setStatus('error');
    }
  }

  if (status === 'sent') {
    return (
      <div role="status" className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-8 text-sm">
        <p className="text-base font-semibold">Thank you. Your request was received.</p>
        <p className="mt-2 text-muted-foreground">We reply by email. Check your inbox and spam folder.</p>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="space-y-4 rounded-2xl border border-border bg-card p-6 shadow-xs" noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="space-y-1.5 text-sm">
          <span className="font-medium">Full name *</span>
          <input name="name" required maxLength={120} autoComplete="name" className={fieldClass} />
        </label>
        <label className="space-y-1.5 text-sm">
          <span className="font-medium">Company *</span>
          <input name="company" required maxLength={160} autoComplete="organization" className={fieldClass} />
        </label>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="space-y-1.5 text-sm">
          <span className="font-medium">Work email *</span>
          <input name="email" type="email" required maxLength={254} autoComplete="email" className={fieldClass} />
        </label>
        <label className="space-y-1.5 text-sm">
          <span className="font-medium">Phone (optional)</span>
          <input name="phone" type="tel" maxLength={32} autoComplete="tel" className={fieldClass} />
        </label>
      </div>
      <label className="block space-y-1.5 text-sm">
        <span className="font-medium">What do you need? *</span>
        <textarea
          name="message"
          required
          minLength={10}
          maxLength={4000}
          rows={5}
          placeholder="Number of agents, countries you call, expected call volume, and any integration you need."
          className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm shadow-2xs focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30"
        />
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
      <Button type="submit" size="lg" className="w-full sm:w-auto" disabled={status === 'sending'}>
        {status === 'sending' ? 'Sending…' : 'Send request'}
      </Button>
    </form>
  );
}
