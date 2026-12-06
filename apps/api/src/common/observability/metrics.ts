/**
 * A small Prometheus registry (text exposition format 0.0.4) for the API (spec 39). It has no dependencies and no
 * unbounded labels: every label is declared when the metric is created, and every value is a closed set chosen by the
 * caller (route templates, status codes, call event types). Tenant ids, phone numbers and user ids never become labels.
 */

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
/** A gauge collector that does not answer in time is dropped for this scrape instead of holding the scrape open. */
const COLLECTOR_TIMEOUT_MS = 2_000;

type Labels = Readonly<Record<string, string>>;

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function assertName(name: string): void {
  if (!NAME_RE.test(name)) throw new TypeError(`invalid metric name: ${name}`);
}

export class Counter {
  private readonly series = new Map<string, { labels: Labels; value: number }>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[],
  ) {
    for (const label of labelNames) {
      if (!LABEL_RE.test(label)) throw new TypeError(`invalid label name: ${label}`);
    }
  }

  /** Adds `by` (default 1) to the series with exactly these labels. Undeclared or missing labels are refused. */
  inc(labels: Labels, by = 1): void {
    if (!Number.isFinite(by) || by < 0) throw new TypeError('a counter only goes up: the increment must be a non-negative number');
    const names = Object.keys(labels);
    if (names.length !== this.labelNames.length || !this.labelNames.every((l) => names.includes(l))) {
      throw new TypeError(`counter ${this.name} needs exactly the labels ${this.labelNames.join(', ')}`);
    }
    const key = this.labelNames.map((l) => `${l}=${labels[l]}`).join('\u0000');
    const entry = this.series.get(key);
    if (entry) entry.value += by;
    else this.series.set(key, { labels: { ...labels }, value: by });
  }

  lines(): string[] {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    const rows = [...this.series.values()].sort((a, b) => this.labelString(a.labels).localeCompare(this.labelString(b.labels)));
    for (const row of rows) out.push(`${this.name}${this.labelString(row.labels)} ${row.value}`);
    return out;
  }

  private labelString(labels: Labels): string {
    if (this.labelNames.length === 0) return '';
    return `{${this.labelNames.map((l) => `${l}="${escapeLabelValue(labels[l] ?? '')}"`).join(',')}}`;
  }
}

export interface GaugeCollector {
  readonly name: string;
  readonly help: string;
  /** Read at scrape time. Throwing drops only this gauge for this scrape (and counts one collector error). */
  readonly collect: () => Promise<number>;
}

export class MetricsRegistry {
  private readonly counters = new Map<string, Counter>();
  private readonly gauges: GaugeCollector[] = [];
  private readonly collectorErrors: Counter;

  constructor() {
    this.collectorErrors = this.counter(
      'azidtalk_metrics_collector_errors_total',
      'Gauge collectors that failed during a scrape, by gauge name.',
      ['collector'],
    );
  }

  /** Creates the counter, or returns the existing one with the same labels. */
  counter(name: string, help: string, labelNames: readonly string[]): Counter {
    assertName(name);
    const existing = this.counters.get(name);
    if (existing) {
      if (existing.labelNames.join(',') !== labelNames.join(',')) throw new TypeError(`metric ${name} exists with other labels`);
      return existing;
    }
    const created = new Counter(name, help, labelNames);
    this.counters.set(name, created);
    return created;
  }

  gauge(name: string, help: string, collect: () => Promise<number>): void {
    assertName(name);
    if (this.gauges.some((g) => g.name === name)) throw new TypeError(`gauge ${name} is already registered`);
    this.gauges.push({ name, help, collect });
  }

  /** Runs every gauge collector, then renders all metrics. Never throws: a failing collector is counted and skipped. */
  async render(): Promise<string> {
    const lines: string[] = [];
    for (const g of this.gauges) {
      try {
        const value = await withTimeout(g.collect(), COLLECTOR_TIMEOUT_MS);
        lines.push(`# HELP ${g.name} ${g.help}`, `# TYPE ${g.name} gauge`, `${g.name} ${value}`);
      } catch {
        this.collectorErrors.inc({ collector: g.name });
      }
    }
    for (const counter of this.counters.values()) lines.push(...counter.lines());
    return `${lines.join('\n')}\n`;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('collector timed out')), ms);
    timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
