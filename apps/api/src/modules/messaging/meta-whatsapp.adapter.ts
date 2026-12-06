import { postProviderJson } from './provider-http.js';
import { type MessagingProvider, ProviderRejectedError, type ProviderSendRequest, type ProviderSendResult } from './messaging.provider.js';

export interface MetaWhatsAppConfig {
  readonly accessToken: string;
  readonly phoneNumberId: string;
  readonly apiVersion: string;
}

/**
 * WhatsApp Cloud API adapter (Meta Graph API). Built only when MESSAGING_WHATSAPP_PROVIDER=meta with
 * META_WHATSAPP_ACCESS_TOKEN and META_WHATSAPP_PHONE_NUMBER_ID set. Free text goes as a text message; a template goes
 * as a template message whose body parameters are the variables. Templates must already be approved in Meta.
 */
export class MetaWhatsAppAdapter implements MessagingProvider {
  constructor(
    private readonly config: MetaWhatsAppConfig,
    private readonly http: typeof fetch = fetch,
  ) {}

  async send(request: ProviderSendRequest): Promise<ProviderSendResult> {
    // Graph API wants the recipient as digits, without the leading "+".
    const to = request.to.replace(/^\+/, '');
    const content = request.template
      ? {
          type: 'template',
          template: {
            name: request.template.id,
            language: { code: request.template.language },
            components: [{ type: 'body', parameters: request.template.params.map((text) => ({ type: 'text', text })) }],
          },
        }
      : { type: 'text', text: { body: request.body, preview_url: false } };
    const url = `https://graph.facebook.com/${this.config.apiVersion}/${this.config.phoneNumberId}/messages`;
    const json = await postProviderJson(
      this.http,
      url,
      { Authorization: `Bearer ${this.config.accessToken}` },
      { messaging_product: 'whatsapp', recipient_type: 'individual', to, ...content },
    );
    const id = (json as { messages?: Array<{ id?: unknown }> } | null)?.messages?.[0]?.id;
    if (typeof id !== 'string' || id === '') throw new ProviderRejectedError('no_message_id');
    return { providerMessageId: id };
  }
}
