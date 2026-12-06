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
import { MESSAGING_WEBHOOK_HEADERS, type MessagingChannel, type ProviderWebhookResponse } from '@azidtalk/shared-types';
import type { Request } from 'express';
import { Public } from '../auth/public.decorator.js';
import { MESSAGING_CONFIG, type MessagingConfig } from './messaging.config.js';
import { MessagingService } from './messaging.service.js';
import { normalizeVonageEvent } from './vonage-events.js';
import { verifyVonageSignedWebhook } from './vonage-webhook-signature.js';
import { verifyWebhookSignature, type WebhookRefusal } from './webhook-signature.js';

/**
 * POST /inbox/webhooks/vonage/events: Vonage Messages API callbacks (inbound and status share this URL). Public, because
 * the caller is Vonage and not a user.
 *
 * Two schemes are accepted, each only when its secret is configured:
 * - Vonage signed webhook: `Authorization: Bearer <JWT>` (HS256, VONAGE_SIGNATURE_SECRET). Needs the raw body, so the
 *   app must be created with `rawBody: true` (main.ts). Without it the route answers 503, never 200.
 * - AZID relay HMAC: `x-azid-timestamp` and `x-azid-signature` (MESSAGING_WEBHOOK_SECRET), over the parsed body.
 * With neither secret configured every request is refused with 503 (fails closed). A refusal logs its reason only.
 */
@Controller('inbox')
export class VonageWebhookController {
  private readonly logger = new Logger(VonageWebhookController.name);

  constructor(
    @Inject(MESSAGING_CONFIG) private readonly config: MessagingConfig,
    @Inject(MessagingService) private readonly messaging: MessagingService,
  ) {}

  @Public()
  @Post('webhooks/vonage/events')
  @HttpCode(200)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('authorization') authorization: string | undefined,
    @Headers(MESSAGING_WEBHOOK_HEADERS.timestamp) timestamp: string | undefined,
    @Headers(MESSAGING_WEBHOOK_HEADERS.signature) signature: string | undefined,
    @Body() body: unknown,
  ): Promise<ProviderWebhookResponse> {
    const { vonageWebhook, webhookSecret } = this.config;
    if (vonageWebhook === null && webhookSecret === null) throw new ServiceUnavailableException({ error: 'unavailable' });

    const nowMs = Date.now();
    let refusal: WebhookRefusal | null = null;
    if (vonageWebhook !== null && authorization !== undefined && authorization.startsWith('Bearer ')) {
      const rawBody = req.rawBody;
      if (rawBody === undefined) {
        this.logger.error('Vonage webhook refused: the raw body is not captured (the app needs rawBody: true)');
        throw new ServiceUnavailableException({ error: 'unavailable' });
      }
      const verdict = verifyVonageSignedWebhook({
        authorization,
        rawBody,
        signatureSecret: vonageWebhook.signatureSecret,
        apiKey: vonageWebhook.apiKey,
        nowMs,
      });
      if (!verdict.ok) refusal = verdict.reason;
    } else if (webhookSecret !== null && (timestamp !== undefined || signature !== undefined)) {
      const verdict = verifyWebhookSignature({ secret: webhookSecret, timestamp, signature, body, nowMs });
      if (!verdict.ok) refusal = verdict.reason;
    } else {
      refusal = 'missing';
    }
    if (refusal !== null) {
      this.logger.warn(`Vonage webhook refused: ${refusal}`);
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    const normalized = normalizeVonageEvent(body);
    if (normalized.kind === 'invalid') throw new BadRequestException({ error: 'bad_request' });
    if (normalized.kind === 'ignored') return { status: 'ignored' };
    const channel: MessagingChannel = normalized.envelope.channel === 'sms' ? 'SMS' : 'WHATSAPP';
    return { status: await this.messaging.ingest(channel, normalized.envelope) };
  }
}
