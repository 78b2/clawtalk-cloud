import { type MessagingProvider, ProviderRejectedError, type ProviderSendRequest, type ProviderSendResult } from './messaging.provider.js';
import { postProviderJson } from './provider-http.js';
import { signVonageApplicationJwt } from './vonage-auth.js';

/** Vonage Messages API send endpoint. Answers 202 with `{ message_uuid }`. */
export const VONAGE_MESSAGES_URL = 'https://api.nexmo.com/v1/messages';

export interface VonageMessagesConfig {
  readonly applicationId: string;
  /** The application private key (PEM). Used only to sign the per-request JWT. */
  readonly privateKeyPem: string;
}

/** Vonage wants numbers without a leading plus sign. */
const digits = (value: string): string => value.replace(/^\+/, '');

/**
 * The Messages API body for one outbound message. Free text is a `text` message. A WhatsApp template is a `template`
 * message whose parameters fill the approved Meta template. A template on SMS is refused before any network call.
 * Exported for tests. The body text is in the result, so callers must never log it.
 */
export function buildVonageMessage(request: ProviderSendRequest): Record<string, unknown> {
  const base = {
    channel: request.channel === 'SMS' ? 'sms' : 'whatsapp',
    from: digits(request.from),
    to: digits(request.to),
    client_ref: request.clientRef,
  };
  if (request.template === undefined) return { message_type: 'text', ...base, text: request.body };
  if (request.channel !== 'WHATSAPP') throw new ProviderRejectedError('template_not_allowed');
  return {
    message_type: 'template',
    ...base,
    template: { name: request.template.id, parameters: [...request.template.params] },
    whatsapp: { locale: request.template.language },
  };
}

/**
 * Vonage Messages adapter for both SMS and WhatsApp. Every call carries a fresh RS256 application JWT. Built only when
 * MESSAGING_PROVIDER=vonage with its credentials (see messaging.config.ts). Failures map to the port's two errors, with
 * short codes only.
 */
export class VonageMessagesAdapter implements MessagingProvider {
  constructor(
    private readonly config: VonageMessagesConfig,
    private readonly http: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async send(request: ProviderSendRequest): Promise<ProviderSendResult> {
    const message = buildVonageMessage(request);
    const token = signVonageApplicationJwt({
      applicationId: this.config.applicationId,
      privateKeyPem: this.config.privateKeyPem,
      nowMs: this.now(),
    });
    const json = await postProviderJson(this.http, VONAGE_MESSAGES_URL, { Authorization: `Bearer ${token}` }, message);
    const id = (json as { message_uuid?: unknown } | null)?.message_uuid;
    if (typeof id !== 'string' || id === '') throw new ProviderRejectedError('no_message_id');
    return { providerMessageId: id };
  }
}
