import { Inject, Injectable, Logger, Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { PgCdrOutboxStore } from '../calls/cdr-outbox.store.js';
import { ClickHouseCdrSink, ClickHouseClient, readOutboxConfig, type OutboxSettings } from './clickhouse.js';
import { OutboxRelay } from './outbox-relay.js';
import { OutboxStore } from './outbox-store.js';

/** Settings token. Read once from the environment at boot (names only are ever logged). */
export const OUTBOX_SETTINGS = 'OUTBOX_SETTINGS';

/** Poll intervals. A busy tenant is drained again at once; an idle sweep waits five seconds. */
const BUSY_POLL_MS = 200;
const IDLE_POLL_MS = 5_000;

/**
 * Runs the relay in the API process, on a timer, when analytics are configured and OUTBOX_RELAY_ENABLED is not 'false'.
 * It never blocks a request and it stops cleanly on shutdown (the in-flight sweep is awaited).
 */
@Injectable()
export class OutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayService.name);
  private relay: OutboxRelay | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private running = false;

  constructor(
    @Inject(OUTBOX_SETTINGS) private readonly settings: OutboxSettings,
    @Inject(ClickHouseClient) private readonly client: ClickHouseClient | null,
    @Inject(OutboxStore) private readonly store: OutboxStore,
  ) {}

  onModuleInit(): void {
    if (!this.client) {
      this.logger.warn('Analytics are off: CLICKHOUSE_URL is not set. CDRs stay in Postgres until it is.');
      return;
    }
    if (!this.settings.relayEnabled) {
      this.logger.log('Outbox relay disabled (OUTBOX_RELAY_ENABLED=false).');
      return;
    }
    this.relay = new OutboxRelay({ store: this.store, sink: new ClickHouseCdrSink(this.client) });
    this.running = true;
    this.schedule(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.inFlight) await this.inFlight;
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.tick().finally(() => {
        this.inFlight = null;
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    let next = IDLE_POLL_MS;
    try {
      const result = await this.relay!.runOnce();
      if (result.delivered > 0 || result.failed > 0) next = BUSY_POLL_MS;
    } catch (err) {
      this.logger.error(`Outbox relay sweep crashed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.schedule(next);
  }
}

@Module({
  providers: [
    { provide: OUTBOX_SETTINGS, useFactory: (): OutboxSettings => readOutboxConfig(process.env) },
    {
      provide: ClickHouseClient,
      inject: [OUTBOX_SETTINGS],
      useFactory: (settings: OutboxSettings): ClickHouseClient | null =>
        settings.clickhouse ? new ClickHouseClient({ config: settings.clickhouse }) : null,
    },
    {
      provide: OutboxStore,
      inject: [PrismaService],
      useFactory: (prisma: PrismaService): OutboxStore => new PgCdrOutboxStore(prisma),
    },
    OutboxRelayService,
  ],
  exports: [ClickHouseClient],
})
export class OutboxModule {}
