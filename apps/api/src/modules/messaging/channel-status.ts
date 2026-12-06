// Read-only status of the messaging channels, for the onboarding page. It reports names of missing settings, never values.

export interface WhatsAppChannelStatus {
  readonly provider: 'disabled' | 'meta';
  readonly configured: boolean;
  /** Names of the server settings still missing. Empty when configured. */
  readonly missing: readonly string[];
}

export interface ChannelStatus {
  readonly whatsapp: WhatsAppChannelStatus;
}

export function channelStatus(env: Record<string, string | undefined>): ChannelStatus {
  const provider = env.MESSAGING_WHATSAPP_PROVIDER === 'meta' ? 'meta' : 'disabled';
  if (provider === 'disabled') {
    return { whatsapp: { provider, configured: false, missing: ['MESSAGING_WHATSAPP_PROVIDER'] } };
  }
  const missing = ['META_WHATSAPP_ACCESS_TOKEN', 'META_WHATSAPP_PHONE_NUMBER_ID'].filter((k) => !env[k] || env[k]?.length === 0);
  return { whatsapp: { provider, configured: missing.length === 0, missing } };
}
