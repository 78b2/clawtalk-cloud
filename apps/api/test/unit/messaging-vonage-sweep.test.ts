// Sprint 12: the restart sweep runs at boot, and once more after the bound, so rows queued just before a crash are
// still picked up. The sweep itself is exercised against the database in messaging-vonage-sweep.int.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUEUED_RECOVERY_AFTER_MS, QueuedRecoveryBoot, type QueuedMessageRecovery } from '../../src/modules/messaging/queued-recovery.js';

describe('QUEUED restart sweep: boot timing (Sprint 12)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function fakeRecovery() {
    const sweep = vi.fn(async () => ({ tenants: 0, claimed: 0 }));
    return { sweep, recovery: { sweep } as unknown as QueuedMessageRecovery };
  }

  it('the bound is two minutes', () => {
    expect(QUEUED_RECOVERY_AFTER_MS).toBe(120_000);
  });

  it('runs a pass at boot, and a second pass once the bound has passed', async () => {
    const { sweep, recovery } = fakeRecovery();
    const boot = new QueuedRecoveryBoot(recovery);
    await boot.onApplicationBootstrap();
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(QUEUED_RECOVERY_AFTER_MS + 5_000);
    expect(sweep).toHaveBeenCalledTimes(2);
    boot.onModuleDestroy();
  });

  it('does not run the second pass after shutdown', async () => {
    const { sweep, recovery } = fakeRecovery();
    const boot = new QueuedRecoveryBoot(recovery);
    await boot.onApplicationBootstrap();
    boot.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(QUEUED_RECOVERY_AFTER_MS * 3);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('a failing boot pass does not stop the process from booting', async () => {
    const sweep = vi.fn(async () => {
      throw new Error('database unavailable');
    });
    const boot = new QueuedRecoveryBoot({ sweep } as unknown as QueuedMessageRecovery);
    await expect(boot.onApplicationBootstrap()).resolves.toBeUndefined();
    boot.onModuleDestroy();
  });
});
