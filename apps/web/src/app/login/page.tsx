'use client';

import { Suspense, useState, type FormEvent } from 'react';
import Image from 'next/image';
import { useRouter, useSearchParams } from 'next/navigation';
import { Activity, GitBranch, Lock, Mail, PhoneCall, ShieldCheck } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { sanitizeNextPath } from '../../lib/auth/next';
import { AuthApiError, getAuthSessionStore } from '../../lib/auth/session';

const DEV_TOOLS = process.env.NEXT_PUBLIC_AZID_DEV_TOOLS === '1';

const DEV_ACCOUNTS = [
  { role: 'ADMIN', label: 'Full Tenant Admin', email: 'devtest-admin@example.invalid', tone: 'bg-violet-500/15 text-violet-700 dark:text-violet-300' },
  { role: 'SUPERVISOR', label: 'Wallboard & Routing', email: 'devtest-sup@example.invalid', tone: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' },
  { role: 'AGENT · 1001', label: 'WebRTC Softphone', email: 'devtest-1001@example.invalid', tone: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
  { role: 'AGENT · 1002', label: 'WebRTC Softphone', email: 'devtest-1002@example.invalid', tone: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
] as const;

const HIGHLIGHTS = [
  { icon: PhoneCall, title: 'WebRTC Softphone', desc: 'HD Opus audio over Kamailio WSS & FreeSWITCH' },
  { icon: GitBranch, title: 'Visual IVR Designer', desc: 'Drag-and-drop routing flows with live simulation' },
  { icon: Activity, title: 'Live Wallboard', desc: 'Real-time agent availability, queues & SLA tracking' },
  { icon: ShieldCheck, title: 'Tenant Isolation', desc: 'Row-level security & ephemeral SIP credentials' },
] as const;

const inputClass =
  'h-10 w-full rounded-lg border border-input bg-background/80 pr-3 pl-9 text-sm shadow-2xs transition focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30';

function mapLoginError(err: unknown): string {
  if (err instanceof AuthApiError) {
    if (err.status === 429 || err.code === 'rate_limited') {
      const minutes = Math.max(1, Math.ceil((err.retryAfterSeconds ?? 60) / 60));
      return `Too many attempts. Try again in ${minutes} minutes.`;
    }
    if (err.status === 403 && err.code === 'account_disabled') {
      return 'This account is disabled. Contact your administrator.';
    }
    return 'Email or password is incorrect.';
  }
  return 'Cannot reach authentication server. Make sure the API is running on port 4000.';
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const store = getAuthSessionStore();
      await store.login(email.trim(), password);
      const nextTarget = sanitizeNextPath(searchParams.get('next'), '/phone');
      router.replace(nextTarget);
    } catch (err) {
      setError(mapLoginError(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="bg-azid-mesh flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="grid w-full max-w-5xl overflow-hidden rounded-2xl border border-border bg-card shadow-xl lg:grid-cols-[1.08fr_440px]">
        {/* Left Hero Brand Showcase (cobalt & deep royal gradient) */}
        <div className="relative hidden flex-col justify-between bg-gradient-to-br from-slate-950 via-blue-950 to-slate-950 p-10 text-slate-100 lg:flex">
          <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top_left,rgba(37,99,235,0.35),transparent_55%),radial-gradient(circle_at_bottom_right,rgba(14,165,233,0.22),transparent_50%)]" />
          <div className="relative z-10 space-y-6">
            <div className="inline-flex items-center gap-2.5 rounded-full border border-blue-400/30 bg-blue-500/15 px-3.5 py-1.5 text-xs font-semibold tracking-wide text-blue-200">
              <span className="size-2 rounded-full bg-emerald-400 animate-pulse" aria-hidden="true" />
              CLOUD CONTACT CENTER PLATFORM
            </div>
            <div className="space-y-4">
              <div className="flex items-center gap-4">
                <Image
                  src="/brand/clawtalk-logo.svg"
                  alt="ClawTalk Cloud"
                  width={132}
                  height={132}
                  unoptimized
                  priority
                  className="h-28 w-28 shrink-0 object-contain drop-shadow-[0_0_24px_rgba(56,189,248,0.35)]"
                />
                <div>
                  <span className="block text-3xl font-bold tracking-tight text-white">ClawTalk Cloud</span>
                  <span className="mt-1 block text-xs font-medium text-sky-300">Unified Voice &amp; Routing Platform</span>
                </div>
              </div>
              <p className="max-w-md text-sm leading-relaxed text-slate-300">
                Unified agent telephony, visual IVR orchestration, ring groups, voicemail storage, and real-time SLA monitoring built for modern support teams.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3 pt-2">
              {HIGHLIGHTS.map((item) => {
                const Icon = item.icon;
                return (
                  <div key={item.title} className="rounded-xl border border-white/10 bg-white/5 p-3.5 backdrop-blur-xs">
                    <Icon className="mb-2 size-4 text-teal-400" aria-hidden="true" />
                    <p className="text-xs font-semibold text-white">{item.title}</p>
                    <p className="mt-1 text-[11px] leading-snug text-slate-400">{item.desc}</p>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="relative z-10 flex items-center justify-between border-t border-white/10 pt-5 text-xs text-slate-400">
            <span>SIP over WSS · Opus 48 kHz</span>
            <span className="font-mono text-teal-300">PostgreSQL FORCE RLS</span>
          </div>
        </div>

        {/* Right Sign-in Form */}
        <div className="flex flex-col justify-center p-7 sm:p-10">
          <header className="mb-6 space-y-1.5">
            <div className="mb-3 flex items-center gap-2.5 lg:hidden">
              <span className="inline-flex items-center justify-center rounded-xl bg-slate-950 p-1.5 shadow-xs">
                <Image src="/brand/clawtalk-logo.svg" alt="ClawTalk Cloud" width={36} height={36} unoptimized className="size-8 object-contain" />
              </span>
              <span className="text-lg font-bold tracking-tight">ClawTalk Cloud</span>
            </div>
            <h1 className="text-2xl font-semibold tracking-tight">Welcome back</h1>
            <p className="text-sm text-muted-foreground">Sign in to your agent or administrator workspace.</p>
          </header>

          <form onSubmit={(e) => void onSubmit(e)} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="login-email" className="block text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Email
              </label>
              <div className="relative">
                <Mail className="pointer-events-none absolute top-3 left-3 size-4 text-muted-foreground" aria-hidden="true" />
                <input
                  id="login-email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  placeholder="devtest-admin@example.invalid"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className={inputClass}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="login-password" className="block text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Password
              </label>
              <div className="relative">
                <Lock className="pointer-events-none absolute top-3 left-3 size-4 text-muted-foreground" aria-hidden="true" />
                <input
                  id="login-password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  placeholder="Enter your workspace password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className={inputClass}
                />
              </div>
            </div>

            {error && (
              <div
                role="alert"
                data-testid="login-error"
                className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm font-medium text-destructive"
              >
                {error}
              </div>
            )}

            <Button type="submit" disabled={submitting} className="h-10 w-full text-sm font-semibold shadow-sm">
              {submitting ? 'Signing in…' : 'Sign in'}
            </Button>
          </form>

          {DEV_TOOLS && (
            <div className="mt-6 space-y-2.5 border-t border-border pt-5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-muted-foreground">Quick-fill dev account</span>
                <span className="font-mono text-[11px] text-muted-foreground">DEV_FIXTURE_PASSWORD</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {DEV_ACCOUNTS.map((acc) => (
                  <button
                    key={acc.email}
                    type="button"
                    onClick={() => setEmail(acc.email)}
                    className="group rounded-lg border border-border bg-muted/40 p-2 text-left transition hover:border-primary/50 hover:bg-accent"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${acc.tone}`}>{acc.role}</span>
                    </div>
                    <span className="mt-1 block text-[11px] font-medium text-foreground">{acc.label}</span>
                    <span className="block truncate font-mono text-[10px] text-muted-foreground group-hover:text-foreground">
                      {acc.email}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<main className="flex min-h-dvh items-center justify-center text-sm text-muted-foreground">Loading...</main>}>
      <LoginForm />
    </Suspense>
  );
}
