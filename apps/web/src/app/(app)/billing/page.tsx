'use client';

// `/billing` (Sprint 9, vault 31): read-only balance, spend-cap state and issued invoices for tenant admins.
// Amounts arrive as integer minor units and are formatted with integer arithmetic only (no floats).
import { useEffect, useState } from 'react';
import { UserRole, type BillingBalanceResponse, type InvoiceRecord } from '@azidtalk/shared-types';
import { Receipt } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { describeApiError } from '../../../lib/api/errors';
import { SubscriptionCard } from '../../../components/billing/subscription-card';

const REFRESH_MS = 30_000;

/** `12345` with currency `USD` becomes `USD 123.45`. Assumes two minor-unit decimals; see the vault note. */
function formatMinor(minor: number, currency: string | null): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const major = Math.floor(abs / 100).toLocaleString('en-US');
  const cents = String(abs % 100).padStart(2, '0');
  return `${currency ?? ''} ${sign}${major}.${cents}`.trim();
}

function Stat({ label, value, hint, testId }: { label: string; value: string; hint?: string; testId: string }) {
  return (
    <div data-testid={testId} className="surface-card rounded-2xl border-t-2 border-t-primary/60 p-5">
      <p className="text-xs font-semibold text-muted-foreground">{label}</p>
      <p className="mt-2.5 text-2xl font-bold tracking-tight tabular-nums">{value}</p>
      {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export default function BillingPage() {
  const { user } = useAuth();
  const { apiClient } = useSoftphone();
  const canView = user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;
  const [balance, setBalance] = useState<BillingBalanceResponse | null>(null);
  const [invoices, setInvoices] = useState<InvoiceRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!canView) return;
    let cancelled = false;
    const load = () =>
      Promise.all([apiClient.billingBalance(), apiClient.billingInvoices()])
        .then(([b, inv]) => {
          if (!cancelled) {
            setBalance(b);
            setInvoices(inv);
            setError(null);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(describeApiError(err));
        });
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [apiClient, canView]);

  if (!canView) {
    return (
      <div className="rounded-2xl border border-border bg-card p-6 text-sm text-muted-foreground shadow-xs">
        Billing is available to administrators.
      </div>
    );
  }

  return (
    <section className="space-y-6">
      <SubscriptionCard />
      <header className="surface-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
        <div className="flex items-center gap-3.5">
          <span className="flex size-11 items-center justify-center rounded-xl bg-primary/12 text-primary ring-1 ring-primary/20">
            <Receipt className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-xl font-bold tracking-tight">Billing</h1>
            <p className="text-xs text-muted-foreground">Read-only workspace balances, spend caps, and issued invoices (UTC).</p>
          </div>
        </div>
      </header>

      {error && (
        <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}

      {balance && balance.currency === null && (
        <p className="rounded-xl border border-border bg-card px-4 py-2.5 text-sm text-muted-foreground">
          No rate plan yet. Usage is recorded and billed once a plan exists.
        </p>
      )}

      {balance === null && !error && <p className="text-sm text-muted-foreground">Loading balances…</p>}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="billing-cards" aria-busy={balance === null}>
        <Stat
          testId="card-owed"
          label="Owed"
          value={balance ? formatMinor(balance.owedMinor, balance.currency) : '—'}
          hint="Usage charged minus payments"
        />
        <Stat testId="card-paid" label="Paid" value={balance ? formatMinor(balance.paidMinor, balance.currency) : '—'} />
        <Stat
          testId="card-cap"
          label="Spend cap"
          value={balance === null ? '—' : balance.spendCapMinor === null ? 'No cap' : formatMinor(balance.spendCapMinor, balance.currency)}
        />
        <Stat
          testId="card-outbound"
          label="Outbound calls"
          value={balance ? (balance.outboundAllowed ? 'Allowed' : 'Refused') : '—'}
          hint={balance && !balance.outboundAllowed ? 'The spend cap has been reached' : undefined}
        />
      </div>

      <div className="surface-card space-y-3 rounded-2xl p-5">
        <h2 className="text-sm font-semibold">Invoices</h2>
        {invoices === null && <p className="text-sm text-muted-foreground">Loading…</p>}
        {invoices !== null && invoices.length === 0 && <p className="text-sm text-muted-foreground">No invoices issued yet.</p>}
        {invoices !== null && invoices.length > 0 && (
          <div className="overflow-x-auto">
            <table data-testid="invoice-table" className="w-full text-left text-sm">
              <thead className="text-xs text-muted-foreground">
                <tr>
                  <th className="py-2 pr-4 font-semibold">Number</th>
                  <th className="py-2 pr-4 font-semibold">Period (UTC)</th>
                  <th className="py-2 pr-4 font-semibold">Lines</th>
                  <th className="py-2 pr-4 text-right font-semibold">Total</th>
                  <th className="py-2 font-semibold">Issued</th>
                </tr>
              </thead>
              <tbody>
                {invoices.map((inv) => (
                  <tr key={inv.id} data-testid="invoice-row" className="border-t border-border">
                    <td className="py-2 pr-4 font-mono">{inv.number}</td>
                    <td className="py-2 pr-4 font-mono">
                      {inv.periodStart} to {inv.periodEnd}
                    </td>
                    <td className="py-2 pr-4 tabular-nums">{inv.lineCount}</td>
                    <td className="py-2 pr-4 text-right font-semibold tabular-nums">{formatMinor(inv.totalMinor, inv.currency)}</td>
                    <td className="py-2 font-mono text-xs">{new Date(inv.issuedAt).toISOString().slice(0, 16).replace('T', ' ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
