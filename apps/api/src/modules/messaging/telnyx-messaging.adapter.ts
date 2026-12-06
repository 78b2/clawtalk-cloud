import { type MessagingProvider, ProviderRejectedError, type ProviderSendRequest, type ProviderSendResult } from './messaging.provider.js';
import { postProviderJson } from './provider-http.js';

/** Telnyx Messaging API: SMS. Answers with `{ data: { id } }`. Profile-based sending, so the profile id goes in the body. */
export const TELNYX_MESSAGES_URL = 'https://api.telnyx.com/v2/messages';
/** Telnyx WhatsApp send. The `whatsapp_message` object picks the type (text or template). Answers `{ data: { id } }`. */
export const TELNYX_WHATSAPP_MESSAGES_URL = 'https://api.telnyx.com/v2/messages/whatsapp';

/** WhatsApp text is capped at 4096 bytes by Telnyx (UTF-8), which is a different unit from the 1600 code points we allow. */
const WHATSAPP_TEXT_MAX_BYTES = 4096;

export interface TelnyxMessagingConfig {
  /** TELNYX_API_KEY. Sent only as the Bearer token; never logged. */
  readonly apiKey: string;
  /** TELNYX_MESSAGING_PROFILE_ID. Required for SMS. */
  readonly messagingProfileId: string;
}

/**
 * The Telnyx SMS body. `from` is our DID, in E.164. The message id is sent as the Idempotency-Key header by the caller,
 * so a retry of the same message is replayed by Telnyx rather than sent twice.
 */
export function buildTelnyxSms(request: ProviderSendRequest, messagingProfileId: string): Record<string, unknown> {
  return { messaging_profile_id: messagingProfileId, from: request.from, to: request.to, text: request.body, type: 'SMS' };
}

/**
 * The Telnyx WhatsApp body. Free text is a `text` whatsapp_message. A template is a `template` whatsapp_message with its
 * approved name and language, and the variables as body parameters in order. Exported for tests. The text is in the
 * result, so callers must never log it.
 */
export function buildTelnyxWhatsApp(request: ProviderSendRequest): Record<string, unknown> {
  if (request.template === undefined) {
    return {
      from: request.from,
      to: request.to,
      whatsapp_message: { type: 'text', text: { body: request.body, preview_url: false } },
    };
  }
  const parameters = request.template.params.map((text) => ({ type: 'text', text }));
  return {
    from: request.from,
    to: request.to,
    whatsapp_message: {
      type: 'template',
      template: {
        name: request.template.id,
        language: { policy: 'deterministic', code: request.template.language },
        components: parameters.length === 0 ? [] : [{ type: 'body', parameters }],
      },
    },
  };
}

/**
 * Telnyx adapter for SMS and WhatsApp. One instance serves both channels. Every call sends the Bearer key and an
 * Idempotency-Key equal to our message id. Failures map to the port's two errors, with short codes only. The body is never
 * put in an error.
 */
export class TelnyxMessagingAdapter implements MessagingProvider {
  constructor(
    private readonly config: TelnyxMessagingConfig,
    private readonly http: typeof fetch = fetch,
  ) {}

  async send(request: ProviderSendRequest): Promise<ProviderSendResult> {
    const isWhatsApp = request.channel === 'WHATSAPP';
    if (!isWhatsApp && request.template !== undefined) throw new ProviderRejectedError('template_not_allowed');
    if (isWhatsApp && Buffer.byteLength(request.body, 'utf8') > WHATSAPP_TEXT_MAX_BYTES && request.template === undefined) {
      throw new ProviderRejectedError('body_too_long');
    }

    const url = isWhatsApp ? TELNYX_WHATSAPP_MESSAGES_URL : TELNYX_MESSAGES_URL;
    const payload = isWhatsApp ? buildTelnyxWhatsApp(request) : buildTelnyxSms(request, this.config.messagingProfileId);
    const json = await postProviderJson(
      this.http,
      url,
      { Authorization: `Bearer ${this.config.apiKey}`, 'Idempotency-Key': request.clientRef },
      payload,
    );
    const id = (json as { data?: { id?: unknown } } | null)?.data?.id;
    if (typeof id !== 'string' || id === '') throw new ProviderRejectedError('no_message_id');
    return { providerMessageId: id };
  }
}
