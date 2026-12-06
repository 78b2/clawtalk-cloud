import { Module } from '@nestjs/common';
import { EslModule } from '../telephony/esl/esl.module.js';
import { AutomationsController } from './automations.controller.js';
import { AutomationsService } from './automations.service.js';
import { AutomationDispatcher, WEBHOOK_SENDER } from './automation-dispatcher.service.js';
import { postWebhookSafely } from './webhook-egress.js';

/**
 * Sprint 11: rules-only automations and the webhook allow-list. The outbound sender is the SSRF-safe client; nothing else
 * in the API may call a customer URL.
 */
@Module({
  imports: [EslModule],
  controllers: [AutomationsController],
  providers: [AutomationsService, AutomationDispatcher, { provide: WEBHOOK_SENDER, useValue: postWebhookSafely }],
  exports: [AutomationsService],
})
export class WebhooksModule {}
