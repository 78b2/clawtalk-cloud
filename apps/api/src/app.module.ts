import { Module } from '@nestjs/common';
import { PresenceEventsModule, RoutingEventsModule, SessionEventsModule } from './common/contracts/index.js';
import { TenantContextModule } from './common/tenant-context/tenant-context.module.js';
import { AppConfigModule } from './config/config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { BillingModule } from './modules/billing/billing.module.js';
import { CallsModule } from './modules/calls/calls.module.js';
import { CampaignsModule } from './modules/campaigns/campaigns.module.js';
import { DialerModule } from './modules/dialer/dialer.module.js';
import { DispositionsModule } from './modules/dispositions/dispositions.module.js';
import { NumbersModule } from './modules/numbers/numbers.module.js';
import { OutboxModule } from './modules/outbox/outbox.module.js';
import { ReportsModule } from './modules/reports/reports.module.js';
import { PresenceModule } from './modules/presence/presence.module.js';
import { RoutingModule } from './modules/routing/routing.module.js';
import { SupervisorModule } from './modules/supervisor/supervisor.module.js';
import { RealtimeModule } from './modules/realtime/realtime.module.js';
import { DevTelephonyModule, isDevCredentialIssuerEnabled } from './modules/telephony/dev/dev-telephony.module.js';
import { PublicContactModule } from './modules/public-contact/public-contact.module.js';
import { PublicSignupModule } from './modules/public-signup/public-signup.module.js';
import { EslModule } from './modules/telephony/esl/esl.module.js';
import { TelephonyModule } from './modules/telephony/telephony.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { WebhooksModule } from './modules/webhooks/webhooks.module.js';
import { RedisModule } from './redis/redis.module.js';
import { MessagingEventsModule } from './modules/messaging/messaging-events.js';
import { MessagingModule } from './modules/messaging/messaging.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { ObservabilityModule } from './common/observability/observability.module.js';

/**
 * Root Nest module (spec 21 WP1–WP5): global `AuthGuard` via `AuthModule`, `TenantContextModule` ALS carrier,
 * `EslModule` + `CallsModule` + `PresenceModule` + `UsersModule` + `RealtimeModule`, and dev-only `DevTelephonyModule` when explicitly enabled.
 */
@Module({
  imports: [
    AppConfigModule,
    TenantContextModule,
    SessionEventsModule,
    PresenceEventsModule,
    RoutingEventsModule,
    DatabaseModule,
    RedisModule,
    AuthModule,
    EslModule,
    HealthModule,
    TelephonyModule,
    CallsModule,
    PresenceModule,
    UsersModule,
    RoutingModule,
    CampaignsModule,
    SupervisorModule,
    RealtimeModule,
    DispositionsModule,
    DialerModule,
    NumbersModule,
    OutboxModule,
    ReportsModule,
    BillingModule,
    WebhooksModule,
    MessagingEventsModule,
    MessagingModule,
    AuditModule,
    ObservabilityModule,
    ...(isDevCredentialIssuerEnabled() ? [DevTelephonyModule] : []),
    PublicContactModule,
    PublicSignupModule,
  ],
})
export class AppModule {}
