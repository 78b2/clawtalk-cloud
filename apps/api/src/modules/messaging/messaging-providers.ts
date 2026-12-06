import type { MessagingChannel } from '@azidtalk/shared-types';
import { MetaWhatsAppAdapter } from './meta-whatsapp.adapter.js';
import type { MessagingConfig } from './messaging.config.js';
import { type MessagingProvider, ProviderUnavailableError, type ProviderSendResult } from './messaging.provider.js';
import { TelnyxMessagingAdapter } from './telnyx-messaging.adapter.js';
import { VonageMessagesAdapter } from './vonage-messages.adapter.js';

/** Injection token: the provider for each channel. Tests override it with the in-memory doubles. */
export abstract class MessagingProviders {
  abstract forChannel(channel: MessagingChannel): MessagingProvider;
}

/** A fixed channel-to-provider map. */
export class StaticMessagingProviders extends MessagingProviders {
  constructor(private readonly byChannel: Readonly<Record<MessagingChannel, MessagingProvider>>) {
    super();
  }

  forChannel(channel: MessagingChannel): MessagingProvider {
    return this.byChannel[channel];
  }
}

/** The provider of a channel that is switched off: every send fails with `provider_unavailable`. */
export class DisabledMessagingProvider implements MessagingProvider {
  send(): Promise<ProviderSendResult> {
    return Promise.reject(new ProviderUnavailableError());
  }
}

/**
 * Builds the production registry from the validated config. A channel gets a real adapter only when its switch is on
 * (the config loader already required its credentials). Otherwise it gets the disabled provider, which makes no call.
 * With MESSAGING_PROVIDER=vonage, both channels share one Vonage adapter. With MESSAGING_PROVIDER=telnyx, both channels
 * share one Telnyx adapter. The legacy MESSAGING_SMS_PROVIDER=telnyx gives the Telnyx adapter to SMS only.
 */
export function createMessagingProviders(config: MessagingConfig, http: typeof fetch = fetch): MessagingProviders {
  if (config.vonage !== null) {
    const vonage = new VonageMessagesAdapter(
      { applicationId: config.vonage.applicationId, privateKeyPem: config.vonage.privateKeyPem },
      http,
    );
    return new StaticMessagingProviders({ SMS: vonage, WHATSAPP: vonage });
  }
  const telnyx: MessagingProvider | null =
    config.telnyx === null
      ? null
      : new TelnyxMessagingAdapter({ apiKey: config.telnyx.apiKey, messagingProfileId: config.telnyx.messagingProfileId }, http);
  const sms: MessagingProvider = config.sms.kind === 'telnyx' && telnyx !== null ? telnyx : new DisabledMessagingProvider();
  let whatsapp: MessagingProvider = new DisabledMessagingProvider();
  if (config.whatsapp.kind === 'telnyx' && telnyx !== null) {
    whatsapp = telnyx;
  } else if (config.whatsapp.kind === 'meta') {
    whatsapp = new MetaWhatsAppAdapter(
      {
        accessToken: config.whatsapp.accessToken,
        phoneNumberId: config.whatsapp.phoneNumberId,
        apiVersion: config.whatsapp.apiVersion,
      },
      http,
    );
  }
  return new StaticMessagingProviders({ SMS: sms, WHATSAPP: whatsapp });
}
