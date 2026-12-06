import { KeyRound, Lock, ScrollText, ShieldCheck, Server, Timer } from 'lucide-react';

export const metadata = { title: 'Security · AZID TALK' };

// Only controls that exist in the product today. Certifications (SOC 2, ISO 27001) are not claimed until they are held.
const CONTROLS = [
  {
    icon: Lock,
    title: 'Encrypted connections',
    body: 'The web app and API are served over HTTPS. The softphone connects over secure WebSocket (WSS). Sign-in cookies are marked Secure.',
  },
  {
    icon: ShieldCheck,
    title: 'Workspace isolation',
    body: 'Every workspace has its own identifier. PostgreSQL row-level security is forced on every tenant table, so queries cannot cross workspaces.',
  },
  {
    icon: KeyRound,
    title: 'Role-based access',
    body: 'Administrators, supervisors and agents see only what their role allows. Phone credentials are issued per session and are short-lived.',
  },
  {
    icon: ScrollText,
    title: 'Audit log',
    body: 'Administrative actions, such as user changes, number changes and routing edits, are recorded with the actor and time.',
  },
  {
    icon: Timer,
    title: 'Rate limits',
    body: 'Sign-in, public forms, outbound calls and messages are rate-limited per account, per IP address or per workspace.',
  },
  {
    icon: Server,
    title: 'Data minimisation',
    body: 'Public form visitors are identified only by a SHA-256 hash of their IP address, never the raw address. Secrets are kept out of logs.',
  },
] as const;

export default function SecurityPage() {
  return (
    <section className="mx-auto max-w-6xl px-4 py-16">
      <header className="mx-auto max-w-2xl text-center">
        <h1 className="text-3xl font-bold tracking-tight">Security</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          This page lists the security controls that are active in the product. To report a vulnerability, email the
          address on the <a href="/contact" className="text-primary underline-offset-4 hover:underline">contact page</a>.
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
