import type { MessagingChannel } from '@azidtalk/shared-types';

/** One outbound message handed to a provider. `body` is the text to deliver: it is never logged. */
export interface ProviderSendRequest {
  readonly channel: MessagingChannel;
  /** Our number the message leaves from (the conversation's DID). WhatsApp adapters use their own phone number id. */
  readonly from: string;
  readonly to: string;
  readonly body: string;
  /** Our message id, so a provider receipt can be matched back to the row. */
  readonly clientRef: string;
  /** Set when the body was rendered from a WhatsApp template. */
  readonly template?: { readonly id: string; readonly language: string; readonly params: readonly string[] };
}

export interface ProviderSendResult {
  /** The provider's own id for the message. Receipts reference it. */
  readonly providerMessageId: string;
}

/** The provider port. Adapters: Telnyx Messaging (SMS and WhatsApp), Vonage Messages, and Meta Cloud API (WhatsApp). All off by default. */
export interface MessagingProvider {
  send(request: ProviderSendRequest): Promise<ProviderSendResult>;
}

/** The provider is switched off, or unreachable. Recorded as failure code `provider_unavailable`. */
export class ProviderUnavailableError extends Error {
  constructor() {
    super('messaging provider unavailable');
    this.name = 'ProviderUnavailableError';
  }
}

/** The provider refused the message. `code` is a short constant of ours (e.g. `http_400`), never provider free text. */
export class ProviderRejectedError extends Error {
  constructor(readonly code: string) {
    super('messaging provider rejected the message');
    this.name = 'ProviderRejectedError';
  }
}
