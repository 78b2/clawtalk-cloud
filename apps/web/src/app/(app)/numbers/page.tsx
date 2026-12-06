'use client';

// `/numbers` (Sprint 9 + Telnyx): the number shop. Supervisors search carrier inventory and view tenant DIDs.
// Admins preview a price, confirm single-use purchase, sync/import owned Telnyx numbers, and release unused ones.
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  UserRole,
  type DidNumberRecord,
  type InventoryNumber,
  type InventoryNumberType,
  type NumberPreviewResponse,
  type OwnedCarrierNumber,
} from '@azidtalk/shared-types';
import { CheckCircle2, Clock, Hash, Phone, RefreshCw, Search, ShieldCheck, ShoppingBag, Sparkles } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { describeApiError } from '../../../lib/api/errors';

const inputClass =
  'h-9 rounded-lg border border-input bg-background px-3 text-sm transition focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30';
const panelClass = 'surface-card space-y-4 rounded-2xl p-5';
const PREVIEW_SECONDS = 300;

const FLORIDA_AREA_CODES = [
  { code: '', region: 'FL', label: 'All Florida (FL)' },
  { code: '305', region: 'FL', label: '305 · Miami' },
  { code: '786', region: 'FL', label: '786 · Miami' },
  { code: '407', region: 'FL', label: '407 · Orlando' },
  { code: '813', region: 'FL', label: '813 · Tampa' },
  { code: '954', region: 'FL', label: '954 · Ft. Lauderdale' },
  { code: '239', region: 'FL', label: '239 · Naples/Bonita' },
  { code: '561', region: 'FL', label: '561 · W. Palm Beach' },
] as const;

const ERROR_TEXT: Readonly<Record<string, string>> = {
  bad_request: 'Some of the values are not valid.',
  not_found: 'That number was not found.',
  number_not_available: 'The carrier cannot quote this number right now. Search again.',
  confirmation_required: 'Preview the price first, then confirm.',
  confirmation_invalid: 'This confirmation expired or was already used. Preview the price again.',
  number_taken: 'This number already belongs to a tenant.',
  number_unavailable: 'The carrier no longer offers this number. Search again.',
  number_in_use: 'A call flow or campaign still uses this number. Remove it there first.',
  number_not_owned: 'This number is not owned on the connected Telnyx account.',
  provider_unavailable: 'The carrier is unavailable. Try again later.',
  numbers_provider_unconfigured: 'No carrier is configured on this platform yet.',
};

const message = (err: unknown): string => describeApiError(err, { codes: ERROR_TEXT });

const money = (p: { amount: string; currency: string }) => `${p.amount} ${p.currency}`;

export default function NumbersPage() {
  const { user } = useAuth();
  const { apiClient } = useSoftphone();
  const isAdmin = user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;
  const canRead = isAdmin || user.role === UserRole.SUPERVISOR;

  const [owned, setOwned] = useState<readonly DidNumberRecord[] | null>(null);
  const [results, setResults] = useState<readonly InventoryNumber[] | null>(null);
  const [countryCode, setCountryCode] = useState('US');
  const [region, setRegion] = useState('FL');
  const [areaCode, setAreaCode] = useState('');
  const [numberType, setNumberType] = useState<InventoryNumberType>('LOCAL');
  const [preview, setPreview] = useState<NumberPreviewResponse | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [busy, setBusy] = useState(false);
  const [carrierOwned, setCarrierOwned] = useState<readonly OwnedCarrierNumber[] | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    apiClient
      .listNumbers()
      .then((numbers) => {
        if (!cancelled) setOwned(numbers);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(message(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, canRead, reload]);

  useEffect(() => {
    if (!preview) return;
    const t = setInterval(() => setSecondsLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [preview]);

  const expired = preview !== null && secondsLeft === 0;

  const summary = useMemo(() => {
    const list = owned ?? [];
    return {
      total: list.length,
      routed: list.filter((n) => n.callFlowId !== null && n.enabled).length,
      unrouted: list.filter((n) => n.callFlowId === null).length,
    };
  }, [owned]);

  async function runSearch(overrides?: { country?: string; regionCode?: string; area?: string; kind?: InventoryNumberType }) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const cc = (overrides?.country ?? countryCode).trim().toUpperCase();
      const reg = (overrides?.regionCode ?? region).trim().toUpperCase();
      const ac = (overrides?.area ?? areaCode).trim();
      const kind = overrides?.kind ?? numberType;
      const found = await apiClient.searchNumberInventory({
        countryCode: cc,
        areaCode: ac || undefined,
        ...(cc === 'US' && reg ? { region: reg } : {}),
        numberType: kind,
        limit: 20,
      });
      setResults(found);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function onSearch(e: FormEvent) {
    e.preventDefault();
    await runSearch();
  }

  async function onPreview(numberE164: string) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await apiClient.previewNumberOrder({ numberE164 });
      setSecondsLeft(PREVIEW_SECONDS);
      setPreview(res);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function onConfirm() {
    if (!preview || expired) return;
    setError(null);
    setBusy(true);
    try {
      const did = await apiClient.orderNumber({ numberE164: preview.numberE164, confirmationToken: preview.confirmationToken });
      setNotice(`${did.number} is now assigned to your tenant.`);
      setResults((prev) => prev?.filter((n) => n.numberE164 !== did.number) ?? null);
      setReload((n) => n + 1);
    } catch (err) {
      setError(message(err));
    } finally {
      setPreview(null);
      setBusy(false);
    }
  }

  async function onRelease(did: DidNumberRecord) {
    if (!window.confirm(`Return ${did.number} to the carrier? It stops billing for this tenant.`)) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await apiClient.releaseNumber(did.id);
      setNotice(`${did.number} was returned to the carrier.`);
      setReload((n) => n + 1);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function onSyncOwned() {
    setError(null);
    setNotice(null);
    setSyncing(true);
    try {
      setCarrierOwned(await apiClient.listOwnedCarrierNumbers());
    } catch (err) {
      setError(message(err));
    } finally {
      setSyncing(false);
    }
  }

  async function onImportOwned(numberE164: string) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const did = await apiClient.importOwnedNumber({ numberE164, label: 'Telnyx US' });
      setNotice(`${did.number} imported and connected to your workspace.`);
      setReload((n) => n + 1);
      await onSyncOwned();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  if (!canRead) {
    return (
      <div className="surface-card rounded-2xl p-6 text-sm text-muted-foreground">
        The number shop is available to supervisors and admins.
      </div>
    );
  }

  return (
    <section className="space-y-6">
      {/* Page Hero */}
      <header className="surface-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
        <div className="flex items-center gap-3.5">
          <span className="flex size-11 items-center justify-center rounded-xl bg-primary/12 text-primary ring-1 ring-primary/20">
            <ShoppingBag className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-xl font-bold tracking-tight">Number Shop</h1>
            <p className="text-xs text-muted-foreground">
              Search live US &amp; Florida Telnyx numbers, inspect transparent monthly rates, or sync numbers owned on your account.
            </p>
          </div>
        </div>
        {isAdmin && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void onSyncOwned()}
            disabled={syncing || busy}
            className="gap-1.5 rounded-xl"
          >
            <RefreshCw className={`size-3.5 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
            {syncing ? 'Syncing…' : 'Sync Telnyx Owned'}
          </Button>
        )}
      </header>

      {/* KPI Strip */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="surface-card rounded-2xl p-4">
          <p className="text-xs font-semibold text-muted-foreground">Workspace Numbers</p>
          <p className="mt-1.5 text-2xl font-bold tracking-tight tabular-nums">{summary.total}</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">Active DIDs assigned to your workspace</p>
        </div>
        <div className="surface-card rounded-2xl p-4">
          <p className="text-xs font-semibold text-muted-foreground">Routed &amp; Live</p>
          <p className="mt-1.5 text-2xl font-bold tracking-tight text-emerald-600 tabular-nums dark:text-emerald-400">{summary.routed}</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">Connected to an active Call Flow</p>
        </div>
        <div className="surface-card rounded-2xl p-4">
          <p className="text-xs font-semibold text-muted-foreground">Telnyx Carrier Rate</p>
          <p className="mt-1.5 text-2xl font-bold tracking-tight text-primary tabular-nums">$0.50/mo</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">US Local DID · Instant SIP trunk attach</p>
        </div>
      </div>

      {error && (
        <p role="alert" data-testid="numbers-error" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p
          role="status"
          data-testid="numbers-notice"
          className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-sm font-medium text-emerald-700 dark:text-emerald-300"
        >
          <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
          <span>{notice}</span>
        </p>
      )}

      {preview && (
        <div data-testid="numbers-preview" className="surface-card space-y-3 rounded-2xl border-primary/40 bg-accent/55 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles className="size-4 text-primary" aria-hidden="true" />
              <h2 className="text-sm font-bold">Confirm purchase</h2>
            </div>
            {expired ? (
              <span className="rounded-full bg-rose-500/15 px-2.5 py-0.5 text-xs font-semibold text-rose-600">Expired</span>
            ) : (
              <span data-testid="preview-countdown" className="inline-flex items-center gap-1 rounded-full bg-card px-2.5 py-0.5 text-xs font-semibold tabular-nums">
                <Clock className="size-3 text-primary" aria-hidden="true" />
                Confirm within {secondsLeft} s.
              </span>
            )}
          </div>
          <p className="text-sm">
            <span className="font-mono font-bold text-primary">{preview.numberE164}</span> costs{' '}
            <span data-testid="preview-monthly" className="font-semibold">
              {money(preview.monthlyPrice)}
            </span>{' '}
            per month
            {preview.setupPrice.amount !== '0.00' && (
              <>
                {' '}
                plus{' '}
                <span data-testid="preview-setup" className="font-semibold">
                  {money(preview.setupPrice)}
                </span>{' '}
                set-up
              </>
            )}
            .
          </p>
          {expired && <p className="text-sm text-destructive">This preview expired. Preview the price again to buy.</p>}
          <div className="flex gap-3">
            <Button type="button" data-testid="confirm-purchase" disabled={busy || expired} onClick={() => void onConfirm()}>
              Confirm purchase
            </Button>
            <Button type="button" variant="outline" onClick={() => setPreview(null)} disabled={busy}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {/* Owned Tenant Numbers */}
      <div className={panelClass}>
        <div className="flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Phone className="size-4 text-primary" aria-hidden="true" />
            Numbers of this tenant
          </h2>
          <span className="text-xs text-muted-foreground tabular-nums">{summary.total} assigned</span>
        </div>
        <ul data-testid="owned-numbers" className="space-y-2">
          {owned?.map((n) => (
            <li
              key={n.id}
              data-testid={`owned-${n.number}`}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/20 px-3.5 py-2.5 text-sm"
            >
              <div className="flex items-center gap-3">
                <span className="flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <Hash className="size-4" aria-hidden="true" />
                </span>
                <div>
                  <span className="block font-mono font-semibold">{n.number}</span>
                  <span className="text-xs text-muted-foreground">
                    {n.callFlowName ? `Routed to ${n.callFlowName}` : 'Not routed yet — configure in Numbers & Groups'}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                    n.enabled ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' : 'bg-muted text-muted-foreground'
                  }`}
                >
                  {n.enabled ? 'Active' : 'Paused'}
                </span>
                {isAdmin && (
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void onRelease(n)}>
                    Release
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
        {owned === null && !error && <p className="text-sm text-muted-foreground">Loading numbers…</p>}
        {owned !== null && owned.length === 0 && (
          <p className="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-6 text-center text-sm text-muted-foreground">
            This tenant has no numbers yet. Search Florida/US inventory below to buy or import one.
          </p>
        )}
      </div>

      {/* Synced Carrier Numbers */}
      {carrierOwned !== null && (
        <div className={panelClass}>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <ShieldCheck className="size-4 text-primary" aria-hidden="true" />
            Telnyx Account Owned Numbers ({carrierOwned.length})
          </h2>
          {carrierOwned.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No purchased numbers found on your Telnyx Space yet. Search and buy a Florida number below, or sync after buying on Telnyx.
            </p>
          ) : (
            <ul className="space-y-2">
              {carrierOwned.map((o) => (
                <li key={o.numberE164} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border px-3.5 py-2.5 text-sm">
                  <span className="font-mono font-semibold">{o.numberE164}</span>
                  {o.status === 'ASSIGNED_HERE' ? (
                    <span className="rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                      Connected
                    </span>
                  ) : (
                    <Button type="button" size="sm" disabled={busy} onClick={() => void onImportOwned(o.numberE164)}>
                      Import &amp; Connect
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Search Carrier Inventory */}
      <div className={panelClass}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Search className="size-4 text-primary" aria-hidden="true" />
            Search the carrier inventory
          </h2>
          <span className="text-xs text-muted-foreground">Florida (FL) presets or custom search</span>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {FLORIDA_AREA_CODES.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => {
                setCountryCode('US');
                setRegion(preset.region);
                setAreaCode(preset.code);
                void runSearch({ country: 'US', regionCode: preset.region, area: preset.code });
              }}
              className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                areaCode === preset.code && region === preset.region && countryCode === 'US'
                  ? 'border-primary bg-accent text-accent-foreground'
                  : 'border-border bg-muted/30 text-muted-foreground hover:bg-muted hover:text-foreground'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <form onSubmit={(e) => void onSearch(e)} className="flex flex-wrap items-end gap-3">
          <label className="text-xs font-medium">
            <span className="mb-1 block">Country (ISO code)</span>
            <input
              aria-label="Country code"
              required
              maxLength={2}
              value={countryCode}
              onChange={(e) => setCountryCode(e.target.value)}
              className={`${inputClass} w-24 uppercase`}
            />
          </label>
          <label className="text-xs font-medium">
            <span className="mb-1 block">State (US)</span>
            <input
              aria-label="State region"
              maxLength={2}
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              placeholder="FL"
              className={`${inputClass} w-20 uppercase`}
            />
          </label>
          <label className="text-xs font-medium">
            <span className="mb-1 block">Area code (optional)</span>
            <input
              aria-label="Area code"
              inputMode="numeric"
              maxLength={6}
              value={areaCode}
              onChange={(e) => setAreaCode(e.target.value)}
              placeholder="305"
              className={`${inputClass} w-32 font-mono`}
            />
          </label>
          <label className="text-xs font-medium">
            <span className="mb-1 block">Number type</span>
            <select value={numberType} onChange={(e) => setNumberType(e.target.value as InventoryNumberType)} className={inputClass}>
              <option value="LOCAL">Local ($0.50/mo)</option>
              <option value="TOLL_FREE">Toll-Free ($0.80/mo)</option>
            </select>
          </label>
          <Button type="submit" size="sm" disabled={busy} data-testid="numbers-search" className="gap-1.5">
            <Search className="size-3.5" aria-hidden="true" />
            Search
          </Button>
        </form>

        {results && (
          <div className="space-y-2 border-t border-border pt-3">
            <ul data-testid="search-results" className="divide-y divide-border rounded-xl border border-border">
              {results.map((n) => (
                <li key={n.numberE164} data-testid={`result-${n.numberE164}`} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-sm hover:bg-muted/25">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="w-36 font-mono font-semibold text-primary">{n.numberE164}</span>
                    <span className="w-44 text-xs text-muted-foreground">{n.locality ?? n.countryCode}</span>
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium">{n.numberType}</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-xs font-semibold tabular-nums text-foreground">{money(n.monthlyPrice)} / month</span>
                    {isAdmin && (
                      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void onPreview(n.numberE164)}>
                        Preview price
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            {results.length === 0 && <p className="text-sm text-muted-foreground">No numbers match this search.</p>}
          </div>
        )}
      </div>
    </section>
  );
}
