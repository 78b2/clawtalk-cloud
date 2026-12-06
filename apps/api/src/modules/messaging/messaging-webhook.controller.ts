import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Inject,
  Logger,
  NotFoundException,
  Param,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { MESSAGING_WEBHOOK_HEADERS, type MessagingChannel, type ProviderWebhookResponse } from '@azidtalk/shared-types';
import { Public } from '../auth/public.decorator.js';
import { type MessagingConfig, MESSAGING_CONFIG } from './messaging.config.js';
import { providerEnvelopeSchema } from './messaging.schemas.js';
import { MessagingService } from './messaging.service.js';
import { verifyWebhookSignature } from './webhook-signature.js';

const CHANNEL_ROUTES: ReadonlyMap<string, MessagingChannel> = new Map([
  ['sms', 'SMS'],
  ['whatsapp', 'WHATSAPP'],
]);

/**
 * POST /inbox/webhooks/:channel: provider events in. Public (no bearer token), because the provider is not a user.
 * The HMAC signature over the body is checked first, so an unsigned, forged or stale request never reaches the parser or
 * the database. A refusal logs its reason only, never the body.
 */
@Controller('inbox')
export class MessagingWebhookController {
  private readonly logger = new Logger(MessagingWebhookController.name);

  constructor(
    @Inject(MESSAGING_CONFIG) private readonly config: MessagingConfig,
    @Inject(MessagingService) private readonly messaging: MessagingService,
  ) {}

  @Public()
  @Post('webhooks/:channel')
  @HttpCode(200)
  async receive(
    @Param('channel') channel: string,
    @Headers(MESSAGING_WEBHOOK_HEADERS.timestamp) timestamp: string | undefined,
    @Headers(MESSAGING_WEBHOOK_HEADERS.signature) signature: string | undefined,
    @Body() body: unknown,
  ): Promise<ProviderWebhookResponse> {
    const route = CHANNEL_ROUTES.get(channel);
    if (route === undefined) throw new NotFoundException({ error: 'not_found' });
    if (this.config.webhookSecret === null) throw new ServiceUnavailableException({ error: 'unavailable' });

    const verdict = verifyWebhookSignature({ secret: this.config.webhookSecret, timestamp, signature, body, nowMs: Date.now() });
    if (!verdict.ok) {
      this.logger.warn(`Messaging webhook refused on ${channel}: ${verdict.reason}`);
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    const parsed = providerEnvelopeSchema.safeParse(body);
    if (!parsed.success || parsed.data.channel !== channel) throw new BadRequestException({ error: 'bad_request' });
    const status = await this.messaging.ingest(route, parsed.data);
    return { status };
  }
}
