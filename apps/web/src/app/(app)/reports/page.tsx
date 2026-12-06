'use client';

// Historical reports (volume, agent performance, peak hours). All dates UTC; Supervisors and above.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgentReportResponse, PeakHoursReportResponse, ReportGranularity, VolumeReportResponse } from '@azidtalk/shared-types';
import { BarChart3, Clock, PhoneCall, RefreshCw, TrendingUp, Users } from 'lucide-react';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { ApiClientError } from '../../../lib/api/client';
import { describeApiError } from '../../../lib/api/errors';

const GRANULARITIES: readonly ReportGranularity[] = ['day', 'week', 'month'];

function utcDay(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
}

function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`;
}

function errorText(err: unknown): string {
  if (err instanceof ApiClientError && err.status === 403) return 'Reports need Supervisor access.';
  if (err instanceof ApiClientError && err.status === 503) return 'Analytics are unavailable right now. Try again shortly.';
  if (err instanceof ApiClientError && err.status === 400) return 'Check the dates: from must be on or before to, and the range at most 366 days.';
  return describeApiError(err);
}

export default function ReportsPage() {
  const { apiClient } = useSoftphone();
  const [granularity, setGranularity] = useState<ReportGranularity>('day');
  const [from, setFrom] = useState(utcDay(29));
  const [to, setTo] = useState(utcDay(0));
  const [volume, setVolume] = useState<VolumeReportResponse | null>(null);
  const [agents, setAgents] = useState<AgentReportResponse | null>(null);
  const [peak, setPeak] = useState<PeakHoursReportResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runReport = useCallback(
    () =>
      Promise.all([
        apiClient.reportVolume({ granularity, from, to }),
        apiClient.reportAgents({ from, to }),
        apiClient.reportPeakHours({ from, to }),
      ]),
    [apiClient, granularity, from, to],
  );

  useEffect(() => {
    let cancelled = false;
    void runReport()
      .then(([v, a, p]) => {
        if (cancelled) return;
        setVolume(v);
        setAgents(a);
        setPeak(p);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, [runReport]);

  const load = () => {
    setLoading(true);
    setError(null);
    runReport()
      .then(([v, a, p]) => {
        setVolume(v);
        setAgents(a);
        setPeak(p);
      })
      .catch((err: unknown) => setError(errorText(err)))
      .finally(() => setLoading(false));
  };

  const peakMax = useMemo(() => Math.max(1, ...(peak?.hours.map((h) => h.calls) ?? [1])), [peak]);

  const totals = useMemo(() => {
    const buckets = volume?.buckets ?? [];
    const calls = buckets.reduce((acc, b) => acc + b.calls, 0);
    const answered = buckets.reduce((acc, b) => acc + b.answered, 0);
    const talkSec = buckets.reduce((acc, b) => acc + b.talkSec, 0);
    const answerRate = calls > 0 ? Math.round((answered / calls) * 100) : 0;
    return { calls, answered, talkSec, answerRate, activeAgents: (agents?.agents ?? []).length };
  }, [agents, volume]);

  return (
    <section className="space-y-6">
      <header className="surface-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
        <div className="flex items-center gap-3.5">
          <span className="flex size-11 items-center justify-center rounded-xl bg-primary/12 text-primary ring-1 ring-primary/20">
            <BarChart3 className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-xl font-bold tracking-tight">Analytics &amp; Reports</h1>
            <p className="text-xs text-muted-foreground">Historical volume breakdown, peak calling windows, and agent talk-time metrics (UTC).</p>
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-2.5">
          <label className="flex flex-col gap-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Granularity
            <select
              aria-label="Granularity"
              value={granularity}
              onChange={(e) => setGranularity(e.target.value as ReportGranularity)}
              className="h-9 rounded-lg border border-input bg-background px-3 text-sm font-normal capitalize text-foreground"
            >
              {GRANULARITIES.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            From (UTC)
            <input
              type="date"
              aria-label="From"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              className="h-9 rounded-lg border border-input bg-background px-3 text-sm font-normal text-foreground"
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            To (UTC)
            <input
              type="date"
              aria-label="To"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="h-9 rounded-lg border border-input bg-background px-3 text-sm font-normal text-foreground"
            />
          </label>
          <Button type="button" size="sm" onClick={load} disabled={loading} className="h-9 gap-1.5 rounded-lg">
            <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Run report</span>
          </Button>
        </div>
      </header>

      {error && (
        <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}
      {volume === null && !error && <p className="text-sm text-muted-foreground">Loading reports…</p>}

      {/* Executive Summary KPIs */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="surface-card rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-muted-foreground">
            <span>Total Calls</span>
            <PhoneCall className="size-4 text-primary" aria-hidden="true" />
          </div>
          <p className="mt-2 text-2xl font-bold tracking-tight tabular-nums">{totals.calls}</p>
        </div>
        <div className="surface-card rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-muted-foreground">
            <span>Answer Rate</span>
            <TrendingUp className="size-4 text-emerald-500" aria-hidden="true" />
          </div>
          <p className="mt-2 text-2xl font-bold tracking-tight tabular-nums">{totals.answerRate}%</p>
        </div>
        <div className="surface-card rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-muted-foreground">
            <span>Total Talk Time</span>
            <Clock className="size-4 text-sky-500" aria-hidden="true" />
          </div>
          <p className="mt-2 font-mono text-2xl font-bold tracking-tight tabular-nums">{formatDuration(totals.talkSec)}</p>
        </div>
        <div className="surface-card rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-muted-foreground">
            <span>Agents with Activity</span>
            <Users className="size-4 text-violet-500" aria-hidden="true" />
          </div>
          <p className="mt-2 text-2xl font-bold tracking-tight tabular-nums">{totals.activeAgents}</p>
        </div>
      </div>

      <div className="surface-card overflow-hidden rounded-2xl">
        <h2 className="border-b border-border px-5 py-3.5 text-sm font-semibold">Call volume</h2>
        <div className="overflow-x-auto">
          <table data-testid="reports-volume" className="w-full text-left text-sm">
            <thead className="border-b border-border bg-muted/35 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-5 py-2.5">Bucket (UTC)</th>
                <th className="px-4 py-2.5 text-right">Calls</th>
                <th className="px-4 py-2.5 text-right">Answered</th>
                <th className="px-4 py-2.5 text-right">Unanswered</th>
                <th className="px-4 py-2.5 text-right">Talk time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {volume !== null && volume.buckets.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-muted-foreground">
                    No calls in this range.
                  </td>
                </tr>
              )}
              {(volume?.buckets ?? []).map((b) => (
                <tr key={b.bucket} className="hover:bg-muted/25">
                  <td className="px-5 py-2.5 font-mono text-xs font-medium">{b.bucket}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{b.calls}</td>
                  <td className="px-4 py-2.5 text-right font-medium text-emerald-600 tabular-nums dark:text-emerald-400">{b.answered}</td>
                  <td className="px-4 py-2.5 text-right text-muted-foreground tabular-nums">{b.unanswered}</td>
                  <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums">{formatDuration(b.talkSec)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="surface-card rounded-2xl">
          <h2 className="border-b border-border px-5 py-3.5 text-sm font-semibold">Peak hours (UTC)</h2>
          <div data-testid="reports-peak-hours" className="space-y-2 px-5 py-4">
            {(peak?.hours ?? []).map((h) => (
              <div key={h.hour} className="grid grid-cols-[3.5rem_1fr_7.5rem] items-center gap-3 text-xs">
                <span className="font-mono font-medium text-muted-foreground">{String(h.hour).padStart(2, '0')}:00</span>
                <div className="h-2.5 overflow-hidden rounded-full bg-muted/50">
                  <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${Math.round((h.calls / peakMax) * 100)}%` }} />
                </div>
                <span className="text-right text-muted-foreground tabular-nums">
                  {h.calls} calls · {h.answered} ans
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="surface-card overflow-hidden rounded-2xl">
          <div className="border-b border-border px-5 py-3.5">
            <h2 className="text-sm font-semibold">Agent performance</h2>
            <p className="text-xs text-muted-foreground">Agents are identified by user ID. Cross-check names in Users &amp; Roles.</p>
          </div>
          <div className="overflow-x-auto">
            <table data-testid="reports-agents" className="w-full text-left text-sm">
              <thead className="border-b border-border bg-muted/35 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-5 py-2.5">User</th>
                  <th className="px-4 py-2.5 text-right">Legs</th>
                  <th className="px-4 py-2.5 text-right">Answered</th>
                  <th className="px-4 py-2.5 text-right">Talk time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {(agents?.agents ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-5 py-8 text-center text-muted-foreground">
                      {loading || agents === null ? 'Loading…' : 'No agent calls in this range.'}
                    </td>
                  </tr>
                ) : (
                  (agents?.agents ?? []).map((a) => (
                    <tr key={a.userId} className="hover:bg-muted/25">
                      <td className="px-5 py-2.5 font-mono text-xs">{a.userId}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums">{a.legs}</td>
                      <td className="px-4 py-2.5 text-right font-medium text-emerald-600 tabular-nums dark:text-emerald-400">{a.answered}</td>
                      <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums">{formatDuration(a.talkSec)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  );
}
