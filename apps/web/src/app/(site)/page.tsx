import Link from 'next/link';
import { Activity, GitBranch, PhoneCall, ShieldCheck, Users, Workflow } from 'lucide-react';

const FEATURES = [
  { icon: PhoneCall, title: 'Browser softphone', body: 'Agents take and place calls from the browser. No desk phone or app install is needed.' },
  { icon: GitBranch, title: 'Visual call flows', body: 'Build greetings, menus, business hours and ring groups on a drag-and-drop canvas.' },
  { icon: Users, title: 'Team routing', body: 'Several agents share one number. Calls ring the team in the order you set.' },
  { icon: Activity, title: 'Live wallboard', body: 'See who is available, who is on a call, and how long callers wait.' },
  { icon: Workflow, title: 'Outbound campaigns', body: 'Upload contacts, respect do-not-call lists, and dial them from one queue.' },
  { icon: ShieldCheck, title: 'Isolated workspaces', body: 'Each company sees only its own data, enforced inside the database.' },
] as const;

export default function LandingPage() {
  return (
    <>
      <section className="bg-azid-mesh">
        <div className="mx-auto max-w-6xl px-4 py-20 text-center sm:py-28">
          <p className="mx-auto mb-5 inline-flex rounded-full border border-primary/30 bg-primary/10 px-3 py-1 text-xs font-semibold tracking-wide text-primary">
            CLOUD CONTACT CENTER
          </p>
          <h1 className="mx-auto max-w-3xl text-4xl font-bold tracking-tight sm:text-5xl">
            Phone support for your team, run from the browser.
          </h1>
          <p className="mx-auto mt-5 max-w-2xl text-base text-muted-foreground sm:text-lg">
            AZID TALK gives your team business phone numbers, a softphone, call flows, and live reports in one web
            app. Plans are monthly. No hardware.
          </p>
          <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Link
              href="/signup"
              className="w-full rounded-md bg-primary px-6 py-3 text-sm font-medium text-primary-foreground shadow-xs transition hover:bg-primary/90 sm:w-auto"
            >
              Create a workspace
            </Link>
            <Link
              href="/contact"
              className="w-full rounded-md border border-border bg-background px-6 py-3 text-sm font-medium transition hover:bg-accent sm:w-auto"
            >
              Request a quote
            </Link>
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-4 py-16">
        <h2 className="text-center text-2xl font-semibold tracking-tight">Everything a support team needs</h2>
        <div className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map((f) => {
            const Icon = f.icon;
            return (
              <div key={f.title} className="rounded-xl border border-border bg-card p-6 shadow-xs">
                <Icon className="mb-3 size-5 text-primary" aria-hidden="true" />
                <h3 className="text-base font-semibold">{f.title}</h3>
                <p className="mt-2 text-sm text-muted-foreground">{f.body}</p>
              </div>
            );
          })}
        </div>
      </section>

      <section className="border-t border-border bg-card/40">
        <div className="mx-auto flex max-w-6xl flex-col items-center gap-4 px-4 py-14 text-center">
          <h2 className="text-2xl font-semibold tracking-tight">Ready to see it with your numbers?</h2>
          <p className="max-w-xl text-sm text-muted-foreground">
            Pick a plan, create your workspace, and connect a phone number. Your first call flow is ready in minutes.
          </p>
          <div className="flex flex-wrap justify-center gap-3">
            <Link href="/pricing" className="rounded-md border border-border bg-background px-5 py-2.5 text-sm font-medium hover:bg-accent">
              See plans
            </Link>
            <Link href="/signup" className="rounded-md bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90">
              Get started
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
