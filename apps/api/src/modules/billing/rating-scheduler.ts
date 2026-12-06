import type { TenantId } from '../../database/tenant-id.js';

/**
 * The rating scheduler (Sprint 12, vault 38). A pass rates every tenant's new CDRs once, by calling the same idempotent
 * `RatingService.rateNewCdrs` that the endpoint uses. Safe to repeat and to run in parallel:
 * - `usage_lines.cdr_id` is UNIQUE and the insert is `ON CONFLICT DO NOTHING`, so a CDR is never booked twice;
 * - `RatingService` takes a transaction-scoped advisory lock per tenant and batch, so two replicas do not rate the same
 *   tenant at the same time (the loser of the lock stops early, and the winner finishes the work);
 * - inside one process, overlapping `runOnce` calls share the pass already in flight.
 *
 * This file has no database or Nest import, so the unit tests exercise it with fake ports.
 */

export const DEFAULT_RATING_INTERVAL_MS = 60_000;
const MIN_RATING_INTERVAL_MS = 1_000;
const MAX_RATING_INTERVAL_MS = 86_400_000;

/** Lists the tenants a pass must visit. Ids only; the rows of a tenant are read inside that tenant's transaction. */
export interface RatingTenantSource {
  listTenantIds(): Promise<readonly TenantId[]>;
}

/** The part of `RatingService` the scheduler uses. */
export interface RatingRunner {
  rateNewCdrs(tenantId: TenantId): Promise<{ readonly created: number; readonly noPlan: boolean }>;
}

export interface RatingPassResult {
  /** Tenants visited by this pass. */
  readonly tenants: number;
  /** Usage lines created by this pass across all tenants. */
  readonly created: number;
  /** Tenants whose rating threw. The pass goes on with the other tenants. */
  readonly failed: number;
}

export interface RatingSchedulerOptions {
  readonly tenants: RatingTenantSource;
  readonly rating: RatingRunner;
  readonly intervalMs: number;
  /** Called once per failed tenant (`null` when the tenant list itself failed). Never receives credentials. */
  readonly onError?: (tenantId: TenantId | null, err: unknown) => void;
}

export class RatingScheduler {
  private inFlight: Promise<RatingPassResult> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private started = false;

  constructor(private readonly options: RatingSchedulerOptions) {}

  /** One pass. A call made while a pass is running returns that pass's result instead of starting another. */
  runOnce(): Promise<RatingPassResult> {
    if (this.inFlight) return this.inFlight;
    const pass = this.pass().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = pass;
    return pass;
  }

  /** Starts the timer: a pass now, then one every `intervalMs`. Calling it twice has no extra effect. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.schedule(0);
  }

  /** Stops the timer and waits for the pass in flight, if any. */
  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.inFlight) await this.inFlight.catch(() => undefined);
  }

  private schedule(delayMs: number): void {
    if (!this.started) return;
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    try {
      await this.runOnce();
    } catch (err) {
      this.options.onError?.(null, err);
    } finally {
      this.schedule(this.options.intervalMs);
    }
  }

  private async pass(): Promise<RatingPassResult> {
    const ids = await this.options.tenants.listTenantIds();
    let created = 0;
    let failed = 0;
    for (const tenantId of ids) {
      try {
        const result = await this.options.rating.rateNewCdrs(tenantId);
        created += result.created;
      } catch (err) {
        failed++;
        this.options.onError?.(tenantId, err);
      }
    }
    return { tenants: ids.length, created, failed };
  }
}

export interface RatingSchedulerConfig {
  /** Off unless `BILLING_RATING_ENABLED` is exactly `true`. Rating moves no money, but it changes what the API reports. */
  readonly enabled: boolean;
  readonly intervalMs: number;
}

/**
 * Reads the scheduler settings from the environment. Fail-closed: anything other than `true` leaves the scheduler off.
 * A malformed or out-of-range interval throws at boot, and the message does not echo the value.
 */
export function readRatingSchedulerConfig(env: Readonly<Record<string, string | undefined>>): RatingSchedulerConfig {
  const enabled = (env.BILLING_RATING_ENABLED ?? '').trim().toLowerCase() === 'true';
  const raw = (env.BILLING_RATING_INTERVAL_MS ?? '').trim();
  if (raw === '') return { enabled, intervalMs: DEFAULT_RATING_INTERVAL_MS };
  if (!/^[0-9]+$/.test(raw)) throw new RangeError('BILLING_RATING_INTERVAL_MS must be a whole number of milliseconds');
  const intervalMs = Number(raw);
  if (intervalMs < MIN_RATING_INTERVAL_MS || intervalMs > MAX_RATING_INTERVAL_MS) {
    throw new RangeError(`BILLING_RATING_INTERVAL_MS must be between ${MIN_RATING_INTERVAL_MS} and ${MAX_RATING_INTERVAL_MS} milliseconds`);
  }
  return { enabled, intervalMs };
}
