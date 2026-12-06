import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { SubscriptionService } from './subscription.service.js';

/** How often the trial sweep runs. Default 10 minutes; `SUBSCRIPTION_SWEEP_MS` overrides it (minimum 60 s). */
export function readSubscriptionSweepIntervalMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.SUBSCRIPTION_SWEEP_MS ?? 600_000);
  if (!Number.isFinite(raw)) return 600_000;
  return Math.max(60_000, Math.floor(raw));
}

/**
 * Suspends workspaces whose trial ended while unpaid. Runs in-process on a timer; each pass is idempotent (a suspended
 * tenant is no longer returned), so overlapping API instances are safe.
 */
@Injectable()
export class SubscriptionSweepService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SubscriptionSweepService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(@Inject(SubscriptionService) private readonly subscriptions: SubscriptionService) {}

  onModuleInit(): void {
    const intervalMs = readSubscriptionSweepIntervalMs(process.env);
    this.timer = setInterval(() => void this.pass(), intervalMs);
    this.timer.unref();
    this.logger.log(`Trial sweep on (every ${intervalMs} ms).`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass. Exposed for tests and for a manual run. Skips if the previous pass is still going. */
  async pass(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      return await this.subscriptions.suspendExpiredTrials();
    } catch (err) {
      const reason = err instanceof Error ? err.name : 'unknown error';
      this.logger.error(`trial sweep failed (${reason})`);
      return 0;
    } finally {
      this.running = false;
    }
  }
}
