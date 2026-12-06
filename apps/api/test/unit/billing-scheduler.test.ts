// Sprint 12 (vault 38): the rating scheduler. A pass rates every tenant once through RatingService's idempotent contract.
// These tests use fake ports only: no database, no network, no money moved.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantId } from '../../src/database/tenant-id.js';
import {
  DEFAULT_RATING_INTERVAL_MS,
  RatingScheduler,
  readRatingSchedulerConfig,
  type RatingRunner,
  type RatingTenantSource,
} from '../../src/modules/billing/rating-scheduler.js';

const T1 = '11111111-1111-4111-8111-111111111111' as TenantId;
const T2 = '22222222-2222-4222-8222-222222222222' as TenantId;
const T3 = '33333333-3333-4333-8333-333333333333' as TenantId;

function tenants(ids: TenantId[]): RatingTenantSource & { listTenantIds: ReturnType<typeof vi.fn> } {
  return { listTenantIds: vi.fn(async () => ids) };
}

/**
 * A fake rating engine with the same contract as RatingService: each CDR becomes at most one usage line, and a replayed
 * CDR creates nothing. `cdrsByTenant` is the set of CDR ids the tenant has.
 */
function fakeRating(cdrsByTenant: Map<TenantId, string[]>, rated = new Set<string>()): RatingRunner & { calls: TenantId[] } {
  const calls: TenantId[] = [];
  return {
    calls,
    async rateNewCdrs(tenantId: TenantId) {
      calls.push(tenantId);
      let created = 0;
      for (const cdr of cdrsByTenant.get(tenantId) ?? []) {
        if (!rated.has(cdr)) {
          rated.add(cdr);
          created++;
        }
      }
      return { created, noPlan: false };
    },
  };
}

describe('RatingScheduler.runOnce (Sprint 12 task 9.2 scheduling)', () => {
  it('rates every tenant from the source and sums the usage lines created', async () => {
    const rating = {
      calls: [] as TenantId[],
      rateNewCdrs: vi.fn(async (id: TenantId) => ({ created: id === T1 ? 2 : id === T2 ? 0 : 5, noPlan: false })),
    };
    const scheduler = new RatingScheduler({ tenants: tenants([T1, T2, T3]), rating, intervalMs: 1000 });

    const result = await scheduler.runOnce();

    expect(result).toEqual({ tenants: 3, created: 7, failed: 0 });
    expect(rating.rateNewCdrs.mock.calls.map((c) => c[0])).toEqual([T1, T2, T3]);
  });

  it('a tenant whose rating throws is counted and reported, and the pass still rates the others', async () => {
    const onError = vi.fn();
    const rating = {
      rateNewCdrs: vi.fn(async (id: TenantId) => {
        if (id === T2) throw new Error('database says no');
        return { created: 1, noPlan: false };
      }),
    };
    const scheduler = new RatingScheduler({ tenants: tenants([T1, T2, T3]), rating, intervalMs: 1000, onError });

    const result = await scheduler.runOnce();

    expect(result).toEqual({ tenants: 3, created: 2, failed: 1 });
    expect(rating.rateNewCdrs).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBe(T2);
  });

  it('a second pass rates nothing twice: each CDR is booked once across repeated and overlapping passes', async () => {
    const cdrs = new Map<TenantId, string[]>([
      [T1, ['c1', 'c2', 'c3']],
      [T2, ['c4']],
    ]);
    const rating = fakeRating(cdrs);
    const scheduler = new RatingScheduler({ tenants: tenants([T1, T2]), rating, intervalMs: 1000 });

    const [a, b] = await Promise.all([scheduler.runOnce(), scheduler.runOnce()]);
    const again = await scheduler.runOnce();

    expect(a).toEqual(b);
    expect(a.created).toBe(4);
    expect(again.created).toBe(0);
    expect(new Set(rating.calls).size).toBe(2);
  });

  it('an overlapping call joins the pass already in flight: each tenant is rated once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rating = {
      rateNewCdrs: vi.fn(async () => {
        await gate;
        return { created: 1, noPlan: false };
      }),
    };
    const scheduler = new RatingScheduler({ tenants: tenants([T1, T2]), rating, intervalMs: 1000 });

    const first = scheduler.runOnce();
    const second = scheduler.runOnce();
    release();

    expect(await first).toEqual(await second);
    expect(rating.rateNewCdrs).toHaveBeenCalledTimes(2);
  });

  it('a failure to list the tenants rejects the pass, and nothing is rated', async () => {
    const rating = { rateNewCdrs: vi.fn(async () => ({ created: 0, noPlan: false })) };
    const source = { listTenantIds: vi.fn(async () => Promise.reject(new Error('lookup down'))) };
    const scheduler = new RatingScheduler({ tenants: source, rating, intervalMs: 1000 });

    await expect(scheduler.runOnce()).rejects.toThrow('lookup down');
    expect(rating.rateNewCdrs).not.toHaveBeenCalled();
  });

  it('a pass after the in-flight one has finished starts a new pass', async () => {
    const rating = { rateNewCdrs: vi.fn(async () => ({ created: 0, noPlan: false })) };
    const scheduler = new RatingScheduler({ tenants: tenants([T1]), rating, intervalMs: 1000 });
    await scheduler.runOnce();
    await scheduler.runOnce();
    expect(rating.rateNewCdrs).toHaveBeenCalledTimes(2);
  });
});

describe('RatingScheduler start and stop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('start() runs a pass at once and then on every interval; stop() ends the passes', async () => {
    const rating = { rateNewCdrs: vi.fn(async () => ({ created: 0, noPlan: false })) };
    const scheduler = new RatingScheduler({ tenants: tenants([T1]), rating, intervalMs: 1000 });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(rating.rateNewCdrs).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(rating.rateNewCdrs).toHaveBeenCalledTimes(2);

    await scheduler.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rating.rateNewCdrs).toHaveBeenCalledTimes(2);
  });

  it('start() is idempotent: a second start does not add a second timer', async () => {
    const rating = { rateNewCdrs: vi.fn(async () => ({ created: 0, noPlan: false })) };
    const scheduler = new RatingScheduler({ tenants: tenants([T1]), rating, intervalMs: 1000 });
    scheduler.start();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(rating.rateNewCdrs).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  it('a pass that fails does not stop the schedule', async () => {
    const source = { listTenantIds: vi.fn().mockRejectedValueOnce(new Error('blip')).mockResolvedValue([T1]) };
    const rating = { rateNewCdrs: vi.fn(async () => ({ created: 0, noPlan: false })) };
    const scheduler = new RatingScheduler({ tenants: source, rating, intervalMs: 1000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(rating.rateNewCdrs).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });
});

describe('readRatingSchedulerConfig (opt-in, fail-closed)', () => {
  it('is disabled unless BILLING_RATING_ENABLED is exactly true, with a one-minute default interval', () => {
    expect(readRatingSchedulerConfig({})).toEqual({ enabled: false, intervalMs: DEFAULT_RATING_INTERVAL_MS });
    expect(readRatingSchedulerConfig({ BILLING_RATING_ENABLED: 'yes' }).enabled).toBe(false);
    expect(readRatingSchedulerConfig({ BILLING_RATING_ENABLED: ' TRUE ' }).enabled).toBe(true);
    expect(DEFAULT_RATING_INTERVAL_MS).toBe(60_000);
  });

  it('reads a valid interval and refuses a malformed or too-short one without echoing the value', () => {
    expect(readRatingSchedulerConfig({ BILLING_RATING_INTERVAL_MS: '5000' }).intervalMs).toBe(5000);
    expect(() => readRatingSchedulerConfig({ BILLING_RATING_INTERVAL_MS: 'abc-secret-looking' })).toThrow(RangeError);
    let message = '';
    try {
      readRatingSchedulerConfig({ BILLING_RATING_INTERVAL_MS: '999' });
    } catch (err) {
      message = String((err as Error).message);
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('999');
  });
});
