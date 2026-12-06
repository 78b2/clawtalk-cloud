import { KeyRound, Lock, ScrollText, ShieldCheck, Server, Timer } from 'lucide-react';

import type { Metadata } from 'next';

import { socialMetadata } from '../../../lib/seo/site';

const SECURITY_DESCRIPTION =
  'How ClawTalk Cloud keeps workspaces isolated, limits access by role, records admin actions, and keeps secrets out of the code.';

export const metadata: Metadata = {
  title: 'Security',
  description: SECURITY_DESCRIPTION,
  alternates: { canonical: '/security' },
  ...socialMetadata({ title: 'Security · ClawTalk Cloud', description: SECURITY_DESCRIPTION, path: '/security' }),
};

// Only controls that exist in the code today. No certifications are claimed.
const CONTROLS = [
  {
    icon: Lock,
    title: 'Encrypted connections',
    body: 'The web app talks to the API over HTTPS, and the softphone uses secure WebSocket (WSS). Production needs a valid TLS certificate.',
  },
  {
    icon: ShieldCheck,
    title: 'Workspace isolation',
    body: 'Every tenant table has PostgreSQL row-level security forced on, so a query cannot read another workspace even if the app has a bug.',
  },
  {
    icon: KeyRound,
    title: 'Role-based access',
    body: 'Administrators, supervisors and agents see only what their role allows. The API checks the role on every request.',
  },
  {
    icon: ScrollText,
    title: 'Audit log',
    body: 'Administrative actions, such as user changes, number changes and routing edits, are recorded with the actor and time.',
  },
  {
    icon: Timer,
    title: 'Rate limits',
    body: 'Sign-in, outbound calls and messages are rate-limited per account or per workspace.',
  },
  {
    icon: Server,
    title: 'Secrets stay in the environment',
    body: 'Passwords, carrier keys and tokens live only in the server .env file, which is git-ignored. The example file has placeholders only.',
  },
] as const;

export default function SecurityPage() {
  return (
    <section className="mx-auto max-w-6xl px-4 py-16">
      <header className="mx-auto max-w-2xl text-center">
        <h1 className="text-3xl font-bold tracking-tight">Security</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          The controls below are in the code. To report a vulnerability, use the repository&apos;s Security tab on GitHub
          so it stays private until a fix is ready.
        </p>
      </header>

      <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
        {CONTROLS.map((c) => {
          const Icon = c.icon;
          return (
            <div key={c.title} className="rounded-xl border border-border bg-card p-6 shadow-xs">
              <Icon className="mb-3 size-5 text-primary" aria-hidden="true" />
              <h2 className="text-base font-semibold">{c.title}</h2>
              <p className="mt-2 text-sm text-muted-foreground">{c.body}</p>
            </div>
          );
        })}
      </div>
    </section>
  );
}
