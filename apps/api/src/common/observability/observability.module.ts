import { Inject, Injectable, Module, type MiddlewareConsumer, type NestModule, type OnModuleDestroy, type OnModuleInit, RequestMethod } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Subscription } from 'rxjs';
import type { Env } from '../../config/env.schema.js';
import { EslModule } from '../../modules/telephony/esl/esl.module.js';
import { CallEventSource } from '../contracts/call-events.js';
import { DialerDepthCollector, OutboxLagCollector } from './observability.collectors.js';
import { MetricsRegistry } from './metrics.js';
import { type MetricsEndpoint, startMetricsServer } from './metrics-server.js';
import { RequestContextMiddleware } from './request-context.middleware.js';

/**
 * Wires the metrics (spec 39): the outbox lag and dialer queue depth gauges (read at scrape time), the call event counter
 * (fed by the bridge's `events$`, labelled by the four event types only), and the separate `/metrics` listener. The
 * listener starts only when `METRICS_PORT` is set, so it is off by default.
 */
@Injectable()
export class ObservabilityService implements OnModuleInit, OnModuleDestroy {
  private subscription: Subscription | undefined;
  private endpoint: MetricsEndpoint | undefined;

  constructor(
    @Inject(MetricsRegistry) private readonly registry: MetricsRegistry,
    @Inject(ConfigService) private readonly config: ConfigService<Env, true>,
    @Inject(CallEventSource) private readonly callEvents: CallEventSource,
    @Inject(OutboxLagCollector) private readonly outbox: OutboxLagCollector,
    @Inject(DialerDepthCollector) private readonly dialer: DialerDepthCollector,
  ) {}

  async onModuleInit(): Promise<void> {
    this.registry.gauge('azidtalk_outbox_lag_seconds', 'Age in seconds of the oldest unsent CDR outbox row.', () =>
      this.outbox.lagSeconds(),
    );
    this.registry.gauge('azidtalk_dialer_queue_depth', 'Contacts waiting in the power dialer queues.', () => this.dialer.depth());

    const calls = this.registry.counter('azidtalk_call_events_total', 'Call events from the ESL bridge, by event type.', ['type']);
    this.subscription = this.callEvents.events$.subscribe((ev) => calls.inc({ type: ev.type }));

    const port = this.config.get('METRICS_PORT', { infer: true });
    if (port !== undefined) {
      this.endpoint = await startMetricsServer(this.registry, { host: this.config.get('METRICS_HOST', { infer: true }), port });
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.subscription?.unsubscribe();
    await this.endpoint?.close().catch(() => undefined);
  }
}

@Module({
  imports: [EslModule],
  providers: [MetricsRegistry, OutboxLagCollector, DialerDepthCollector, RequestContextMiddleware, ObservabilityService],
  exports: [MetricsRegistry],
})
export class ObservabilityModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
