import { Module } from '@nestjs/common';
import { ChannelStatusController } from './channel-status.controller.js';
import { InboxController } from './inbox.controller.js';
import { MessageDispatcher } from './message-dispatcher.js';
import { MESSAGING_CONFIG, MESSAGING_ENV_KEYS, type MessagingConfig, loadMessagingConfig } from './messaging.config.js';
import { MessagingProviders, createMessagingProviders } from './messaging-providers.js';
import { MessagingService } from './messaging.service.js';
import { QueuedMessageRecovery, QueuedRecoveryBoot } from './queued-recovery.js';
import { MessagingWebhookController } from './messaging-webhook.controller.js';
import { TelnyxWebhookController } from './telnyx-webhook.controller.js';
import { VonageWebhookController } from './vonage-webhook.controller.js';

/**
 * Provider keys are read from the process environment only, and validated by loadMessagingConfig. They are not in
 * the typed env schema yet (follow-up: add them to env.schema.ts so they get the same boot-time validation).
 */
function messagingEnv(): Record<string, string | undefined> {
  return Object.fromEntries(MESSAGING_ENV_KEYS.map((key) => [key, process.env[key]]));
}

/**
 * Sprint 10 omnichannel messaging, with Sprint 12 Vonage and Telnyx. Providers are disabled unless their env switch and
 * credentials are set (see messaging.config.ts). The event bus is provided globally by MessagingEventsModule.
 */
@Module({
  controllers: [ChannelStatusController, InboxController, MessagingWebhookController, VonageWebhookController, TelnyxWebhookController],
  providers: [
    {
      provide: MESSAGING_CONFIG,
      useFactory: (): MessagingConfig => loadMessagingConfig(messagingEnv()),
    },
    {
      provide: MessagingProviders,
      inject: [MESSAGING_CONFIG],
      useFactory: (config: MessagingConfig): MessagingProviders => createMessagingProviders(config),
    },
    MessageDispatcher,
    MessagingService,
    QueuedMessageRecovery,
    QueuedRecoveryBoot,
  ],
  exports: [MessagingService, MessageDispatcher],
})
export class MessagingModule {}
