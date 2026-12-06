import type { Metadata } from 'next';
import Link from 'next/link';
import { Activity, GitBranch, PhoneCall, ShieldCheck, Users, Workflow } from 'lucide-react';
import { REPO_URL, SITE_DESCRIPTION, SITE_NAME, siteUrl, socialMetadata } from '../../lib/seo/site';

const TITLE = 'Open-source alternative to CloudTalk';
const DESCRIPTION =
  'ClawTalk Cloud is a free, open-source, self-hosted alternative to CloudTalk. Business phone numbers, a browser softphone, visual call flows, a live wallboard and outbound campaigns.';

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: '/' },
  ...socialMetadata({ title: TITLE, description: DESCRIPTION, path: '/' }),
};

const FEATURES = [
  { icon: PhoneCall, title: 'Browser softphone', body: 'Agents take and place calls from the browser. No desk phone or app install is needed.' },
  { icon: GitBranch, title: 'Visual call flows', body: 'Build greetings, menus, business hours and ring groups on a drag-and-drop canvas.' },
  { icon: Users, title: 'Team routing', body: 'Several agents share one number. Calls ring the team in the order you set.' },
  { icon: Activity, title: 'Live wallboard', body: 'See who is available, who is on a call, and how long callers wait.' },
  { icon: Workflow, title: 'Outbound campaigns', body: 'Upload contacts, respect do-not-call lists, and dial them from one queue.' },
  { icon: ShieldCheck, title: 'Isolated workspaces', body: 'Each company sees only its own data, enforced inside the database.' },
] as const;

const REASONS = [
  {
    title: 'You own the code',
    body: 'Released under the MIT License. Read it, change it, and run it on your own server, without asking a vendor first.',
  },
  {
    title: 'Your data stays with you',
    body: 'Contacts and call records live in your own PostgreSQL database, and recordings and voicemail in your own file storage (MinIO or S3).',
  },
  {
    title: 'No seat fees from us',
    body: 'Add as many agents as you like. You pay only your phone carrier for numbers and minutes, and your own hosting.',
  },
  {
    title: 'Rules, not AI',
    body: 'Routing and dialing follow rules you set, so the same call always takes the same path. There is no AI in the product.',
  },
] as const;

const FAQS = [
  {
    q: 'Is ClawTalk Cloud an open-source alternative to CloudTalk?',
    a: 'Yes. ClawTalk Cloud covers many of the same core features as hosted cloud contact centers such as CloudTalk: business phone numbers, a browser softphone, call flows, team routing, a live wallboard and outbound campaigns. The code is MIT licensed and you run it yourself. ClawTalk Cloud is not made by or affiliated with CloudTalk.',
  },
  {
    q: 'Is ClawTalk Cloud free?',
    a: 'The software is free under the MIT License, with no per-seat fee. You pay your phone carrier for numbers and call minutes, plus the cost of the server you run it on.',
  },
  {
    q: 'Where do the phone numbers come from?',
    a: 'Numbers are bought or imported through Telnyx, a phone carrier. Each number is then sent to a call flow. The phone numbers guide in the repository explains each step.',
  },
  {
    q: 'Does it use AI?',
    a: 'No. Routing, call flows and dialing follow fixed rules that you set, so the same input always gives the same result.',
  },
] as const;

const SOFTWARE_JSON_LD = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: SITE_NAME,
  description: SITE_DESCRIPTION,
  url: siteUrl().toString(),
  codeRepository: REPO_URL,
  applicationCategory: 'BusinessApplication',
  operatingSystem: 'Any modern web browser',
  license: 'https://opensource.org/licenses/MIT',
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
};

const FAQ_JSON_LD = {
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: FAQS.map((f) => ({
    '@type': 'Question',
    name: f.q,
    acceptedAnswer: { '@type': 'Answer', text: f.a },
  })),
};

// Structured data for search engines. Escape "<" so the JSON cannot close the script tag early.
function jsonLd(data: object): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

export default function LandingPage() {
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(SOFTWARE_JSON_LD) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(FAQ_JSON_LD) }} />

      <section className="bg-azid-mesh">
        <div className="mx-auto max-w-6xl px-4 py-20 text-center sm:py-28">
          <p className="mx-auto mb-5 inline-flex rounded-full border border-primary/30 bg-primary/10 px-3 py-1 text-xs font-semibold tracking-wide text-primary">
            OPEN-SOURCE CONTACT CENTER
          </p>
          <h1 className="mx-auto max-w-3xl text-4xl font-bold tracking-tight sm:text-5xl">
            Open-source cloud contact center, run from your browser
          </h1>
          <p className="mx-auto mt-5 max-w-2xl text-base text-muted-foreground sm:text-lg">
            ClawTalk Cloud is a free, self-hosted alternative to hosted contact centers such as CloudTalk. Get business
            phone numbers, a softphone, call flows and a live wallboard in one web app, with no hardware and no per-seat
            fees.
          </p>
          <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Link
              href="/login"
              className="w-full rounded-md bg-primary px-6 py-3 text-sm font-medium text-primary-foreground shadow-xs transition hover:bg-primary/90 sm:w-auto"
            >
              Sign in
            </Link>
            <a
              href={`${REPO_URL}/blob/main/docs/getting-started.md`}
              className="w-full rounded-md border border-border bg-background px-6 py-3 text-sm font-medium transition hover:bg-accent sm:w-auto"
            >
              Read the setup guide
            </a>
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-4 py-16">
        <h2 className="text-center text-2xl font-semibold tracking-tight">Why choose an open-source contact center?</h2>
        <div className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {REASONS.map((r) => (
            <div key={r.title} className="rounded-xl border border-border bg-card p-6 shadow-xs">
              <h3 className="text-base font-semibold">{r.title}</h3>
              <p className="mt-2 text-sm text-muted-foreground">{r.body}</p>
            </div>
          ))}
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

      <section className="mx-auto max-w-3xl px-4 py-16">
        <h2 className="text-center text-2xl font-semibold tracking-tight">Frequently asked questions</h2>
        <dl className="mt-10 space-y-6">
          {FAQS.map((f) => (
            <div key={f.q} className="rounded-xl border border-border bg-card p-6 shadow-xs">
              <dt className="text-base font-semibold">{f.q}</dt>
              <dd className="mt-2 text-sm text-muted-foreground">{f.a}</dd>
            </div>
          ))}
        </dl>
      </section>
    </>
  );
}
