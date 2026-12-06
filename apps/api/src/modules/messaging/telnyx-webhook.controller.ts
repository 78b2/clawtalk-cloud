import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Inject,
  Logger,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
  type RawBodyRequest,
} from '@nestjs/common';
import { type MessagingChannel, type ProviderWebhookResponse } from '@azidtalk/shared-types';
import type { Request } from 'express';
import { Public } from '../auth/public.decorator.js';
import { MESSAGING_CONFIG, type MessagingConfig } from './messaging.config.js';
import { MessagingService } from './messaging.service.js';
import { normalizeTelnyxEvent } from './telnyx-events.js';
import { TELNYX_WEBHOOK_HEADERS, verifyTelnyxSignedWebhook } from './telnyx-webhook-signature.js';

/**
 * POST /inbox/webhooks/telnyx/events: Telnyx messaging callbacks (inbound and delivery receipts share this URL). Public,
 * because the caller is Telnyx and not a user.
 *
 * The only accepted scheme is Telnyx's Ed25519 signature over `telnyx-timestamp|raw body`, verified with TELNYX_PUBLIC_KEY.
 * It needs the raw body, so the app must be created with `rawBody: true` (main.ts). Without it the route answers 503, never
 * 200. A stale timestamp (more than 300 s from now) is refused. A refusal logs its reason only, never the body.
 */
@Controller('inbox')
export class TelnyxWebhookController {
  private readonly logger = new Logger(TelnyxWebhookController.name);

  constructor(
    @Inject(MESSAGING_CONFIG) private readonly config: MessagingConfig,
    @Inject(MessagingService) private readonly messaging: MessagingService,
  ) {}

  @Public()
  @Post('webhooks/telnyx/events')
  @HttpCode(200)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers(TELNYX_WEBHOOK_HEADERS.signature) signature: string | undefined,
    @Headers(TELNYX_WEBHOOK_HEADERS.timestamp) timestamp: string | undefined,
    @Body() body: unknown,
  ): Promise<ProviderWebhookResponse> {
    const { telnyxWebhook } = this.config;
    if (telnyxWebhook === null) throw new ServiceUnavailableException({ error: 'unavailable' });

    const rawBody = req.rawBody;
    if (rawBody === undefined) {
      this.logger.error('Telnyx webhook refused: the raw body is not captured (the app needs rawBody: true)');
      throw new ServiceUnavailableException({ error: 'unavailable' });
    }

    const verdict = verifyTelnyxSignedWebhook({
      signature,
      timestamp,
      rawBody,
      publicKey: telnyxWebhook.publicKey,
      nowMs: Date.now(),
    });
    if (!verdict.ok) {
      this.logger.warn(`Telnyx webhook refused: ${verdict.reason}`);
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    const normalized = normalizeTelnyxEvent(body);
    if (normalized.kind === 'invalid') throw new BadRequestException({ error: 'bad_request' });
    if (normalized.kind === 'ignored') return { status: 'ignored' };
    const channel: MessagingChannel = normalized.envelope.channel === 'sms' ? 'SMS' : 'WHATSAPP';
    return { status: await this.messaging.ingest(channel, normalized.envelope) };
  }
}
