import type { MessagingChannel } from '@azidtalk/shared-types';
import { type MessagingProvider, ProviderRejectedError, type ProviderSendRequest, type ProviderSendResult } from './messaging.provider.js';

/**
 * Deterministic test double for a messaging provider. Records every request it accepts and returns predictable ids
 * (`mem-sms-1`, `mem-whatsapp-2`, ...). `failNext` makes the next send reject with the given code. It never touches
 * the network, and it is never wired in production: the production registry only builds real or disabled adapters.
 */
export class InMemoryMessagingProvider implements MessagingProvider {
  readonly sent: ProviderSendRequest[] = [];
  readonly providerIds: string[] = [];
  private seq = 0;
  private readonly failures: string[] = [];

  constructor(private readonly channel: MessagingChannel) {}

  failNext(code = 'provider_rejected'): void {
    this.failures.push(code);
  }

  reset(): void {
    this.sent.length = 0;
    this.providerIds.length = 0;
    this.failures.length = 0;
    this.seq = 0;
  }

  send(request: ProviderSendRequest): Promise<ProviderSendResult> {
    const code = this.failures.shift();
    if (code !== undefined) return Promise.reject(new ProviderRejectedError(code));
    this.sent.push(request);
    const providerMessageId = `mem-${this.channel.toLowerCase()}-${++this.seq}`;
    this.providerIds.push(providerMessageId);
    return Promise.resolve({ providerMessageId });
  }
}
