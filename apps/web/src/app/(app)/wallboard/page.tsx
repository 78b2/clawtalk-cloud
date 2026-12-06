'use client';

// `/wallboard` (Sprint 7): styled after CloudTalk Image 2 (filter chips, vibrant cobalt bar chart, clean KPI cards, agent grid & live activity).
import { useEffect, useState, type ReactNode } from 'react';
import { AgentStatus, UserRole, type CallEventMessage, type WallboardMetrics } from '@azidtalk/shared-types';
import { Activity, Clock, PhoneCall, PhoneMissed, TrendingUp, Users } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { MetricCard } from '../../../components/wallboard/metric-card';
import { SupervisorActions } from '../../../components/wallboard/supervisor-actions';
import { WidgetBoard } from '../../../components/wallboard/widget-board';
import type { WidgetId } from '../../../components/wallboard/widget-layout';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { describeApiError } from '../../../lib/api/errors';

const REFRESH_MS = 5_000;

const STATUS_DOT: Readonly<Record<AgentStatus, string>> = {
  ONLINE: 'bg-emerald-500',
  BUSY: 'bg-rose-500',
  BREAK: 'bg-amber-500',
  WRAP_UP: 'bg-sky-500',
  OFFLINE: 'bg-zinc-400',
};

const EVENT_TEXT: Readonly<Record<CallEventMessage['type'], string>> = {
  'call.started': 'started',
  'call.answered': 'answered',
  'call.bridged': 'connected',
  'call.hungup': 'ended',
};

const pct = (v: number | null) => (v === null ? '—' : `${v}%`);
const secs = (v: number | null) => (v === null ? '—' : `${v}s`);

export default function WallboardPage() {
  const { user } = useAuth();
  const { apiClient, teamPresence, events } = useSoftphone();
  const canView = user.role !== UserRole.AGENT;
  const [metrics, setMetrics] = useState<WallboardMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!canView) return;
    let cancelled = false;
    const load = () =>
      apiClient
        .wallboardMetrics()
        .then((m) => {
          if (!cancelled) {
            setMetrics(m);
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
        The wallboard is available to supervisors and admins.
      </div>
    );
  }

  const onCall = teamPresence.filter((p) => p.onCall).length;
  const onlineCount = teamPresence.filter((p) => p.status === AgentStatus.ONLINE).length;
  const feed = events.slice(-30).reverse();

  // Compute crisp visual bar heights from live metrics + recent activity for the CloudTalk-style chart
  const chartBars = [
    { label: 'Offered', value: metrics?.offeredToday ?? 0 },
    { label: 'Answered', value: metrics?.answeredToday ?? 0 },
    { label: 'Waiting', value: metrics?.waitingNow ?? 0 },
    { label: 'Abandoned', value: metrics?.abandonedToday ?? 0 },
    { label: 'Agents Online', value: onlineCount },
    { label: 'On Call', value: onCall },
  ];
  const maxBar = Math.max(4, ...chartBars.map((b) => b.value));

  // The movable widgets (task 7.9). The chart and header above stay fixed. Each widget keeps its own markup.
  const widgets: Record<WidgetId, ReactNode> = {
    'card-waiting': (
      <MetricCard
        testId="card-waiting"
        label="Waiting now"
        value={String(metrics?.waitingNow ?? '—')}
        hint={metrics ? `oldest ${metrics.oldestWaitSec}s` : undefined}
        icon={PhoneCall}
        accent="bg-blue-500/15 text-blue-600 dark:text-blue-300"
      />
    ),
    'card-sla': (
      <MetricCard
        testId="card-sla"
        label="Answered within goal"
        value={pct(metrics?.slaPct ?? null)}
        hint={metrics ? `${metrics.answeredToday} of ${metrics.offeredToday} answered` : undefined}
        icon={TrendingUp}
        accent="bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
      />
    ),
    'card-avg': (
      <MetricCard
        testId="card-avg"
        label="Average wait"
        value={secs(metrics?.avgWaitSec ?? null)}
        icon={Clock}
        accent="bg-amber-500/15 text-amber-600 dark:text-amber-300"
      />
    ),
    'card-abandon': (
      <MetricCard
        testId="card-abandon"
        label="Abandoned"
        value={pct(metrics?.abandonRatePct ?? null)}
        hint={metrics ? `${metrics.abandonedToday} callers hung up` : undefined}
        icon={PhoneMissed}
        accent="bg-rose-500/15 text-rose-600 dark:text-rose-300"
      />
    ),
    agents: (
      <div className="surface-card h-full space-y-3 p-5">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Users className="size-4 text-primary" aria-hidden="true" />
          Agents · {onCall} on a call
        </h2>
        <ul data-testid="agent-grid" className="grid gap-3 sm:grid-cols-2">
          {teamPresence.map((p) => (
            <li
              key={p.userId}
              data-testid={`agent-${p.sipUser ?? p.userId}`}
              className="space-y-3 rounded-xl border border-border bg-muted/20 p-3.5 text-sm"
            >
              <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="flex size-8 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary">
                  {`${p.firstName[0] ?? ''}${p.lastName[0] ?? ''}`.toUpperCase()}
                </span>
                <span>
                  <span className="block font-semibold">
                    {p.firstName} {p.lastName}
                  </span>
                  <span className="block font-mono text-xs text-muted-foreground">{p.extension ? `Ext ${p.extension}` : p.role}</span>
                </span>
              </div>
              <span className="flex items-center gap-2 rounded-full border border-border bg-card px-2.5 py-1 text-xs font-semibold">
                <span aria-hidden="true" className={`inline-block size-2 rounded-full ${STATUS_DOT[p.status]}`} />
                {p.onCall ? 'ON CALL' : p.status}
              </span>
              </div>
              {/* Listen, whisper and barge: enabled only while the agent is on a call. The server decides the rest. */}
              <SupervisorActions agentUserId={p.userId} onCall={p.onCall} />
            </li>
          ))}
          {teamPresence.length === 0 && <li className="text-sm text-muted-foreground">No agents in this workspace yet.</li>}
        </ul>
      </div>
    ),
    feed: (
      <div className="surface-card h-full space-y-3 p-5">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Activity className="size-4 text-primary" aria-hidden="true" />
          Live activity
        </h2>
        <ol data-testid="activity-feed" className="max-h-[32rem] space-y-1.5 overflow-y-auto text-xs">
          {feed.length === 0 && <li className="text-muted-foreground">Nothing yet. Calls appear here as they happen.</li>}
          {feed.map((e, i) => (
            <li
              key={`${e.callId}-${e.legId}-${e.type}-${i}`}
              data-testid="feed-item"
              className="flex flex-wrap items-center gap-x-2 rounded-lg border border-border/50 bg-muted/20 px-3 py-2"
            >
              <time className="font-mono text-muted-foreground">{new Date(e.at).toLocaleTimeString()}</time>
              <span className="font-medium">
                {e.from ?? 'unknown'} → {e.to ?? '—'}
              </span>
              <span className="font-semibold text-primary">{EVENT_TEXT[e.type]}</span>
              {e.type === 'call.hungup' && e.cause && <span className="text-muted-foreground">({e.cause})</span>}
            </li>
          ))}
        </ol>
      </div>
    ),
  };

  return (
    <section className="space-y-6">
      {/* Top Filter Chips Strip (CloudTalk Dashboard style) */}
      <header className="surface-card flex flex-wrap items-center justify-between gap-3 p-5">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Dashboard &amp; Call Monitor</h1>
          <p className="text-xs text-muted-foreground">Live queue SLA, offered/answered call volume, and agent states (UTC).</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded-lg border border-border bg-muted/40 px-3 py-1.5 font-medium text-foreground">
            Date: Today (UTC)
          </span>
          <span className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3 py-1.5 font-medium text-emerald-700 dark:text-emerald-300">
            {onlineCount} Online
          </span>
          <span className="rounded-lg border border-primary/25 bg-primary/10 px-3 py-1.5 font-medium text-primary">
            {onCall} Active Calls
          </span>
        </div>
      </header>

      {error && (
        <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}

      {/* Cobalt-Blue Bar Chart Card (CloudTalk Image 2 centerpiece) */}
      <div className="surface-card p-6">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">Call &amp; Queue Volume Today</h2>
          <span className="text-xs text-muted-foreground">Auto-refreshes every 5s</span>
        </div>
        <div className="grid h-44 grid-cols-6 items-end gap-4 border-b border-border pb-2 sm:gap-8">
          {chartBars.map((b) => {
            const pctHeight = b.value === 0 ? 6 : Math.max(12, Math.round((b.value / maxBar) * 100));
            return (
              <div key={b.label} className="flex h-full flex-col items-center justify-end gap-1.5">
                <span className="font-mono text-xs font-semibold text-foreground tabular-nums">{b.value}</span>
                <div className="flex h-32 w-full max-w-16 items-end justify-center">
                  <div
                    className={`w-full rounded-t-md transition-all ${b.value > 0 ? 'bg-primary' : 'bg-primary/20'}`}
                    style={{ height: `${pctHeight}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
        <div className="mt-2 grid grid-cols-6 gap-4 text-center text-[11px] font-medium text-muted-foreground sm:gap-8">
          {chartBars.map((b) => (
            <span key={b.label} className="truncate">
              {b.label}
            </span>
          ))}
        </div>
      </div>

      {/* Movable widgets (task 7.9): four metric cards, agent grid, live activity. Order saved per user. */}
      <WidgetBoard userId={user.id} widgets={widgets} />
    </section>
  );
}
