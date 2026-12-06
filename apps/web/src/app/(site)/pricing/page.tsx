import Link from 'next/link';
import { Check } from 'lucide-react';
import { PLANS } from '../../../lib/site/plans';

export const metadata = { title: 'Pricing · AZID TALK' };

function limitLabel(plan: (typeof PLANS)[number]): string {
  const seats = plan.maxSeats === null ? 'Custom agent seats' : `Up to ${plan.maxSeats} agent seats`;
  const numbers = plan.maxNumbers === null ? 'Custom phone numbers' : `Up to ${plan.maxNumbers} phone numbers`;
  return `${seats} · ${numbers}`;
}

export default function PricingPage() {
  return (
    <section className="mx-auto max-w-6xl px-4 py-16">
      <header className="mx-auto max-w-2xl text-center">
        <h1 className="text-3xl font-bold tracking-tight">Plans</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Every plan is billed monthly. A plan limits how many agent seats and phone numbers your workspace can have. If
          a payment fails, the workspace is suspended until the balance is paid.
        </p>
      </header>

      <div className="mt-12 grid gap-6 lg:grid-cols-3">
        {PLANS.map((plan) => (
          <article
            key={plan.id}
            className={`flex flex-col rounded-2xl border bg-card p-7 shadow-xs ${plan.id === 'business' ? 'border-primary ring-1 ring-primary/30' : 'border-border'}`}
          >
            <h2 className="text-lg font-semibold">{plan.name}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{plan.summary}</p>
            <p className="mt-5 text-2xl font-bold">
              {plan.priceUsdMonthly === null ? (plan.id === 'enterprise' ? 'Custom' : 'Price at launch') : `$${plan.priceUsdMonthly}/mo`}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">{limitLabel(plan)}</p>
            <ul className="mt-6 flex-1 space-y-2.5 text-sm">
              {plan.highlights.map((h) => (
                <li key={h} className="flex gap-2">
                  <Check className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-hidden="true" />
                  <span>{h}</span>
                </li>
              ))}
            </ul>
            <Link
              href={plan.id === 'enterprise' ? '/contact' : `/signup?plan=${plan.id}`}
              className="mt-8 inline-flex justify-center rounded-md bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              {plan.ctaLabel}
            </Link>
          </article>
        ))}
      </div>

      <p className="mx-auto mt-10 max-w-2xl text-center text-xs text-muted-foreground">
        Prices are not final. The amount is shown in your workspace before you pay. Taxes and phone number charges are
        listed at checkout. Questions? <Link href="/contact" className="underline-offset-4 hover:underline">Contact us</Link>.
      </p>
    </section>
  );
}
