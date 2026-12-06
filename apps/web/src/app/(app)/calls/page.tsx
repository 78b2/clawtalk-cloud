'use client';

// `/calls` styled after CloudTalk Image 1: top underline tabs, circular disposition icons, search bar, and right detail panel.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CdrRecord } from '@azidtalk/shared-types';
import { ArrowDownLeft, ArrowUpRight, Copy, PhoneMissed, RefreshCw, Search } from 'lucide-react';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { describeApiError } from '../../../lib/api/errors';

const DISPOSITIONS = ['', 'ANSWERED', 'BUSY', 'NO_ANSWER', 'CANCELED', 'FAILED'] as const;

const DISP_LABEL: Record<string, string> = {
  '': 'All Calls',
  ANSWERED: 'Answered',
  BUSY: 'Busy',
  NO_ANSWER: 'Missed',
  CANCELED: 'Canceled',
  FAILED: 'Failed',
};

const DISP_BADGE: Record<string, string> = {
  ANSWERED: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  BUSY: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  NO_ANSWER: 'bg-orange-500/15 text-orange-700 dark:text-orange-300',
  CANCELED: 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-400',
  FAILED: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
};

function formatSecs(sec: number): string {
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export default function CallsPage() {
  const { apiClient, events } = useSoftphone();
  const [items, setItems] = useState<readonly CdrRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [disposition, setDisposition] = useState('');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState(false);
  // Starts true: the table says "Loading call records…" until the first list answers.
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.listCdrs({ limit: 50, ...(disposition ? { disposition } : {}) });
      setItems(res.items);
      setTotal(res.total);
    } catch (err) {
      setError(describeApiError(err));
    } finally {
      setLoading(false);
    }
  }, [apiClient, disposition]);

  useEffect(() => {
    let cancelled = false;
    void apiClient
      .listCdrs({ limit: 50, ...(disposition ? { disposition } : {}) })
      .then((res) => {
        if (!cancelled) {
          setItems(res.items);
          setTotal(res.total);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(describeApiError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, disposition]);

  useEffect(() => {
    const last = events[events.length - 1];
    if (last?.type === 'call.hungup') {
      const t = setTimeout(() => void load(), 300);
      return () => clearTimeout(t);
    }
  }, [events, load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (r) =>
        (r.callerNumber ?? '').toLowerCase().includes(q) ||
        (r.destinationNumber ?? '').toLowerCase().includes(q) ||
        (r.sipUser ?? '').toLowerCase().includes(q) ||
        r.hangupCause.toLowerCase().includes(q),
    );
  }, [items, search]);

  const selected = useMemo(() => filtered.find((r) => r.id === selectedId) ?? filtered[0] ?? null, [filtered, selectedId]);

  const copyCallId = async (id: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(id).catch(() => undefined);
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 1500);
    }
  };

  return (
    <section className="grid gap-6 xl:grid-cols-[1fr_320px]">
      {/* Left Main Call History Card */}
      <div className="surface-card overflow-hidden">
        {/* CloudTalk-style Underline Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5">
          <div className="flex flex-wrap gap-5">
            {DISPOSITIONS.map((d) => (
              <button
                key={d || 'ALL'}
                type="button"
                onClick={() => setDisposition(d)}
                className={`border-b-2 py-3.5 text-sm font-medium transition ${
                  disposition === d ? 'border-primary font-semibold text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                {DISP_LABEL[d]}
              </button>
            ))}
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => void load()} disabled={loading} className="my-2 rounded-lg">
            <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Refresh</span>
          </Button>
        </div>

        {/* Search & Count Strip */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
          <div className="relative w-full max-w-xs">
            <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" aria-hidden="true" />
            <input
              aria-label="Search calls"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search number or cause..."
              className="h-9 w-full rounded-lg border border-input bg-background pr-3 pl-9 text-sm focus:border-primary focus:outline-none"
            />
          </div>
          <span className="text-xs font-medium text-muted-foreground">
            Showing <strong className="text-foreground">{filtered.length}</strong> of {total}
          </span>
        </div>

        {error && <p className="px-5 pt-3 text-sm text-destructive">{error}</p>}

        <div className="overflow-x-auto">
          <table data-testid="cdr-table" className="w-full text-left text-sm">
            <thead className="border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground">
              <tr>
                <th className="px-5 py-3">Call</th>
                <th className="px-4 py-3">Contact / Endpoint</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Date</th>
                <th className="px-4 py-3 text-right">Cause</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-5 py-10 text-center text-muted-foreground">
                    {loading ? 'Loading call records…' : 'No calls recorded yet.'}
                  </td>
                </tr>
              ) : (
                filtered.map((row) => {
                  const missed = row.disposition === 'NO_ANSWER' || row.disposition === 'FAILED' || row.disposition === 'BUSY';
                  const isActive = selected?.id === row.id;
                  return (
                    <tr
                      key={row.id}
                      tabIndex={0}
                      aria-current={isActive ? 'true' : undefined}
                      onClick={() => setSelectedId(row.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedId(row.id);
                        }
                      }}
                      className={`cursor-pointer transition hover:bg-muted/30 focus-visible:outline-2 focus-visible:outline-ring ${isActive ? 'bg-accent/40' : ''}`}
                    >
                      <td className="px-5 py-3">
                        <div className="flex items-center gap-3">
                          <span
                            className={`flex size-8 shrink-0 items-center justify-center rounded-full text-white ${
                              missed ? 'bg-orange-500' : row.leg === 'A' ? 'bg-emerald-500' : 'bg-blue-600'
                            }`}
                          >
                            {missed ? (
                              <PhoneMissed className="size-4" aria-hidden="true" />
                            ) : row.leg === 'B' ? (
                              <ArrowDownLeft className="size-4" aria-hidden="true" />
                            ) : (
                              <ArrowUpRight className="size-4" aria-hidden="true" />
                            )}
                          </span>
                          <div>
                            <p className="font-semibold text-foreground">
                              {missed ? 'Missed call' : row.leg === 'A' ? 'Outgoing call' : 'Incoming leg'}
                            </p>
                            <p className="font-mono text-xs text-muted-foreground tabular-nums">{formatSecs(row.billsec)}</p>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <p className="font-medium text-primary">{row.callerNumber ?? row.sipUser ?? '—'}</p>
                        <p className="font-mono text-xs text-muted-foreground">→ {row.destinationNumber ?? '—'}</p>
                      </td>
                      <td className="px-4 py-3">
                        <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${DISP_BADGE[row.disposition] ?? ''}`}>
                          {row.disposition}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-xs text-muted-foreground">
                        {new Date(row.startedAt).toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-muted-foreground">{row.hangupCause}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Right Contact / Call Detail Inspector (CloudTalk Image 1 right column) */}
      <aside className="surface-card h-fit space-y-5 p-6">
        {selected ? (
          <>
            <div className="flex flex-col items-center text-center">
              <span className="flex size-16 items-center justify-center rounded-full bg-primary/15 text-lg font-bold text-primary">
                {(selected.callerNumber ?? selected.sipUser ?? 'AZ').slice(-4).toUpperCase()}
              </span>
              <h2 className="mt-3 text-base font-bold text-foreground">{selected.callerNumber ?? selected.sipUser ?? 'Unknown caller'}</h2>
              <p className="text-xs text-muted-foreground">Destination: {selected.destinationNumber ?? '—'}</p>
              <div className="mt-4 flex w-full gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => void copyCallId(selected.callId)} className="flex-1 gap-1.5">
                  <Copy className="size-3.5" aria-hidden="true" />
                  <span>{copiedId ? 'Copied!' : 'Copy ID'}</span>
                </Button>
                <Button type="button" size="sm" className="flex-1" onClick={() => setSelectedId(selected.id)}>
                  Details
                </Button>
              </div>
            </div>

            <dl className="space-y-3 border-t border-border pt-4 text-xs">
              <div>
                <dt className="text-muted-foreground">Disposition</dt>
                <dd className="mt-1">
                  <span className={`rounded-full px-2.5 py-0.5 font-semibold ${DISP_BADGE[selected.disposition] ?? ''}`}>
                    {selected.disposition}
                  </span>
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Duration (Billsec)</dt>
                <dd className="mt-0.5 font-mono font-semibold text-foreground">{formatSecs(selected.billsec)} ({selected.billsec}s)</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">SIP Leg / Extension</dt>
                <dd className="mt-0.5 font-mono text-foreground">
                  Leg {selected.leg} · {selected.sipUser ?? 'PSTN / Routing'}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Hangup Cause</dt>
                <dd className="mt-0.5 font-mono text-foreground">{selected.hangupCause}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Started At</dt>
                <dd className="mt-0.5 text-foreground">{new Date(selected.startedAt).toLocaleString()}</dd>
              </div>
            </dl>
          </>
        ) : (
          <div className="py-10 text-center text-xs text-muted-foreground">Select a call record to inspect details.</div>
        )}
      </aside>
    </section>
  );
}
