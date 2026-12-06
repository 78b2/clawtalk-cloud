import { Gauge, type LucideIcon } from 'lucide-react';

// One KPI card on the wallboard (Sprint 7 task 7.9 makes each card a movable widget).
export function MetricCard({
  label,
  value,
  hint,
  testId,
  icon: Icon = Gauge,
  accent,
}: {
  label: string;
  value: string;
  hint?: string;
  testId: string;
  icon?: LucideIcon;
  accent: string;
}) {
  return (
    <div data-testid={testId} className="h-full rounded-2xl border border-border bg-card p-5 shadow-xs">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold text-muted-foreground">{label}</p>
        <span className={`flex size-8 items-center justify-center rounded-lg ${accent}`}>
          <Icon className="size-4" aria-hidden="true" />
        </span>
      </div>
      <p className="mt-2.5 text-3xl font-bold tracking-tight tabular-nums">{value}</p>
      {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}
