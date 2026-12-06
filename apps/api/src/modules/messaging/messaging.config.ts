import { readFileSync } from 'node:fs';
import type { KeyObject } from 'node:crypto';
import { z } from 'zod';
import { isRsaPrivateKeyPem } from './vonage-auth.js';
import { parseTelnyxPublicKey } from './telnyx-webhook-signature.js';

// Sprint 10: messaging configuration. Providers are disabled by default; a real adapter needs its env switch AND its
// credentials; nothing reaches the network while the switches are off. Error messages name keys, never values.
// Sprint 12: MESSAGING_PROVIDER=vonage routes SMS and WhatsApp through the Vonage Messages API.
// Sprint 12 (Telnyx): MESSAGING_PROVIDER=telnyx routes SMS and WhatsApp through the Telnyx Messaging API, and verifies
// Telnyx webhooks with TELNYX_PUBLIC_KEY (Ed25519).

/** Nest injection token for the validated messaging configuration. */
export const MESSAGING_CONFIG = 'MESSAGING_CONFIG';

/** Every environment key the messaging module reads. Secrets come only from here, never from code or config files. */
export const MESSAGING_ENV_KEYS = [
  'MESSAGING_WEBHOOK_SECRET',
  'MESSAGING_PROVIDER',
  'MESSAGING_SMS_PROVIDER',
  'MESSAGING_WHATSAPP_PROVIDER',
  'TELNYX_API_KEY',
  'TELNYX_MESSAGING_PROFILE_ID',
  'TELNYX_PUBLIC_KEY',
  'META_WHATSAPP_ACCESS_TOKEN',
  'META_WHATSAPP_PHONE_NUMBER_ID',
  'META_GRAPH_API_VERSION',
  'VONAGE_API_KEY',
  'VONAGE_API_SECRET',
  'VONAGE_APPLICATION_ID',
  'VONAGE_PRIVATE_KEY_PATH',
  'VONAGE_SIGNATURE_SECRET',
] as const;

/** SMS through a provider. The credentials are in `MessagingConfig.telnyx`, shared by both channels. */
export type SmsConfig = { readonly kind: 'disabled' } | { readonly kind: 'telnyx' } | { readonly kind: 'vonage' };

export type WhatsAppConfig =
  | { readonly kind: 'disabled' }
  | { readonly kind: 'meta'; readonly accessToken: string; readonly phoneNumberId: string; readonly apiVersion: string }
  | { readonly kind: 'telnyx' }
  | { readonly kind: 'vonage' };

/** Credentials that sign outbound Messages API calls. Present only when MESSAGING_PROVIDER=vonage. */
export interface VonageSendConfig {
  readonly applicationId: string;
  /** Read from VONAGE_PRIVATE_KEY_PATH at boot and checked to be an RSA private key. Never logged. */
  readonly privateKeyPem: string;
}

/** Verifies Vonage signed webhooks. Present whenever VONAGE_SIGNATURE_SECRET is set, independent of the send switch. */
export interface VonageWebhookConfig {
  readonly signatureSecret: string;
  /** VONAGE_API_KEY when set: a signed webhook must name this account. */
  readonly apiKey: string | null;
}

/** Credentials that send through Telnyx. Present when MESSAGING_PROVIDER=telnyx, or the legacy MESSAGING_SMS_PROVIDER=telnyx. */
export interface TelnyxSendConfig {
  /** TELNYX_API_KEY. Used only as the Bearer token. Never logged. */
  readonly apiKey: string;
  /** TELNYX_MESSAGING_PROFILE_ID. */
  readonly messagingProfileId: string;
}

/** Verifies Telnyx webhooks. Present whenever TELNYX_PUBLIC_KEY is set, and required under MESSAGING_PROVIDER=telnyx. */
export interface TelnyxWebhookConfig {
  /** The parsed Ed25519 public key. The base64 text is never kept. */
  readonly publicKey: KeyObject;
}

export interface MessagingConfig {
  /** Shared HMAC secret for the AZID relay webhook. Null means that scheme is refused (fail closed). */
  readonly webhookSecret: string | null;
  readonly sms: SmsConfig;
  readonly whatsapp: WhatsAppConfig;
  readonly vonage: VonageSendConfig | null;
  readonly vonageWebhook: VonageWebhookConfig | null;
  readonly telnyx: TelnyxSendConfig | null;
  readonly telnyxWebhook: TelnyxWebhookConfig | null;
}

/**
 * Thrown when the messaging configuration is invalid. The message names keys only, never values, so a bad secret
 * or credential cannot reach the logs.
 */
export class MessagingConfigError extends Error {
  constructor(readonly keys: readonly string[]) {
    super(`Invalid messaging configuration. Fix these keys: ${keys.join(', ')}`);
    this.name = 'MessagingConfigError';
  }
}

const schema = z.object({
  MESSAGING_WEBHOOK_SECRET: z.string().min(32).optional(),
  MESSAGING_PROVIDER: z.enum(['disabled', 'vonage', 'telnyx']).default('disabled'),
  MESSAGING_SMS_PROVIDER: z.enum(['disabled', 'telnyx']).default('disabled'),
  MESSAGING_WHATSAPP_PROVIDER: z.enum(['disabled', 'meta']).default('disabled'),
  TELNYX_API_KEY: z.string().min(1).optional(),
  TELNYX_MESSAGING_PROFILE_ID: z.string().min(1).max(128).optional(),
  TELNYX_PUBLIC_KEY: z.string().min(1).max(256).optional(),
  META_WHATSAPP_ACCESS_TOKEN: z.string().min(1).optional(),
  META_WHATSAPP_PHONE_NUMBER_ID: z
    .string()
    .regex(/^\d{5,20}$/)
    .optional(),
  META_GRAPH_API_VERSION: z
    .string()
    .regex(/^v\d{1,2}\.\d{1,2}$/)
    .default('v21.0'),
  VONAGE_API_KEY: z.string().min(1).max(64).optional(),
  VONAGE_API_SECRET: z.string().min(1).optional(),
  VONAGE_APPLICATION_ID: z.uuid().optional(),
  VONAGE_PRIVATE_KEY_PATH: z.string().min(1).max(4096).optional(),
  VONAGE_SIGNATURE_SECRET: z.string().min(1).optional(),
});

/** Reads the private key file. The default is the real file system; tests pass a stub. */
export type ReadKeyFile = (path: string) => string;
const readKeyFromDisk: ReadKeyFile = (path) => readFileSync(path, 'utf8');

/**
 * Validates the raw environment. A real adapter is enabled only when its switch is on AND its credentials are set;
 * a switch that is on without its credentials is a boot error, so a half-configured provider never runs silently.
 * `MESSAGING_PROVIDER=vonage` needs VONAGE_API_SECRET, VONAGE_APPLICATION_ID and VONAGE_PRIVATE_KEY_PATH, and it
 * conflicts with an explicit Telnyx or Meta switch. `MESSAGING_PROVIDER=telnyx` needs TELNYX_API_KEY,
 * TELNYX_MESSAGING_PROFILE_ID and TELNYX_PUBLIC_KEY, and it conflicts the same way.
 */
export function loadMessagingConfig(
  raw: Readonly<Record<string, string | undefined>>,
  readKeyFile: ReadKeyFile = readKeyFromDisk,
): MessagingConfig {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new MessagingConfigError([...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? '(root)')))]);
  }
  const env = parsed.data;
  const missing: string[] = [];

  const vonageWebhook: VonageWebhookConfig | null =
    env.VONAGE_SIGNATURE_SECRET === undefined ? null : { signatureSecret: env.VONAGE_SIGNATURE_SECRET, apiKey: env.VONAGE_API_KEY ?? null };

  // A malformed public key is refused whatever the switches say: it could never verify a webhook.
  let telnyxWebhook: TelnyxWebhookConfig | null = null;
  if (env.TELNYX_PUBLIC_KEY !== undefined) {
    const publicKey = parseTelnyxPublicKey(env.TELNYX_PUBLIC_KEY);
    if (publicKey === null) throw new MessagingConfigError(['TELNYX_PUBLIC_KEY']);
    telnyxWebhook = { publicKey };
  }

  if (env.MESSAGING_PROVIDER === 'vonage') {
    const conflicts = [
      ...(env.MESSAGING_SMS_PROVIDER !== 'disabled' ? ['MESSAGING_SMS_PROVIDER'] : []),
      ...(env.MESSAGING_WHATSAPP_PROVIDER !== 'disabled' ? ['MESSAGING_WHATSAPP_PROVIDER'] : []),
    ];
    const { VONAGE_API_SECRET: apiSecret, VONAGE_APPLICATION_ID: applicationId, VONAGE_PRIVATE_KEY_PATH: keyPath } = env;
    if (apiSecret === undefined) missing.push('VONAGE_API_SECRET');
    if (applicationId === undefined) missing.push('VONAGE_APPLICATION_ID');
    if (keyPath === undefined) missing.push('VONAGE_PRIVATE_KEY_PATH');
    if (missing.length > 0 || applicationId === undefined || keyPath === undefined) throw new MessagingConfigError(missing);
    if (conflicts.length > 0) throw new MessagingConfigError(conflicts);

    let privateKeyPem: string;
    try {
      privateKeyPem = readKeyFile(keyPath);
    } catch {
      throw new MessagingConfigError(['VONAGE_PRIVATE_KEY_PATH']);
    }
    if (!isRsaPrivateKeyPem(privateKeyPem)) throw new MessagingConfigError(['VONAGE_PRIVATE_KEY_PATH']);

    return {
      webhookSecret: env.MESSAGING_WEBHOOK_SECRET ?? null,
      sms: { kind: 'vonage' },
      whatsapp: { kind: 'vonage' },
      vonage: { applicationId, privateKeyPem },
      vonageWebhook,
      telnyx: null,
      telnyxWebhook,
    };
  }

  if (env.MESSAGING_PROVIDER === 'telnyx') {
    const conflicts = [
      ...(env.MESSAGING_SMS_PROVIDER !== 'disabled' ? ['MESSAGING_SMS_PROVIDER'] : []),
      ...(env.MESSAGING_WHATSAPP_PROVIDER !== 'disabled' ? ['MESSAGING_WHATSAPP_PROVIDER'] : []),
    ];
    const { TELNYX_API_KEY: apiKey, TELNYX_MESSAGING_PROFILE_ID: messagingProfileId } = env;
    if (apiKey === undefined) missing.push('TELNYX_API_KEY');
    if (messagingProfileId === undefined) missing.push('TELNYX_MESSAGING_PROFILE_ID');
    if (telnyxWebhook === null) missing.push('TELNYX_PUBLIC_KEY');
    if (missing.length > 0 || apiKey === undefined || messagingProfileId === undefined || telnyxWebhook === null) {
      throw new MessagingConfigError(missing);
    }
    if (conflicts.length > 0) throw new MessagingConfigError(conflicts);

    return {
      webhookSecret: env.MESSAGING_WEBHOOK_SECRET ?? null,
      sms: { kind: 'telnyx' },
      whatsapp: { kind: 'telnyx' },
      vonage: null,
      vonageWebhook,
      telnyx: { apiKey, messagingProfileId },
      telnyxWebhook,
    };
  }

  // Legacy SMS-only switch (Sprint 10). Its keys are unchanged; the public key stays optional here.
  let telnyx: TelnyxSendConfig | null = null;
  let sms: SmsConfig = { kind: 'disabled' };
  if (env.MESSAGING_SMS_PROVIDER === 'telnyx') {
    if (env.TELNYX_API_KEY === undefined) missing.push('TELNYX_API_KEY');
    if (env.TELNYX_MESSAGING_PROFILE_ID === undefined) missing.push('TELNYX_MESSAGING_PROFILE_ID');
    if (env.TELNYX_API_KEY !== undefined && env.TELNYX_MESSAGING_PROFILE_ID !== undefined) {
      sms = { kind: 'telnyx' };
      telnyx = { apiKey: env.TELNYX_API_KEY, messagingProfileId: env.TELNYX_MESSAGING_PROFILE_ID };
    }
  }

  let whatsapp: WhatsAppConfig = { kind: 'disabled' };
  if (env.MESSAGING_WHATSAPP_PROVIDER === 'meta') {
    if (env.META_WHATSAPP_ACCESS_TOKEN === undefined) missing.push('META_WHATSAPP_ACCESS_TOKEN');
    if (env.META_WHATSAPP_PHONE_NUMBER_ID === undefined) missing.push('META_WHATSAPP_PHONE_NUMBER_ID');
    if (env.META_WHATSAPP_ACCESS_TOKEN !== undefined && env.META_WHATSAPP_PHONE_NUMBER_ID !== undefined) {
      whatsapp = {
        kind: 'meta',
        accessToken: env.META_WHATSAPP_ACCESS_TOKEN,
        phoneNumberId: env.META_WHATSAPP_PHONE_NUMBER_ID,
        apiVersion: env.META_GRAPH_API_VERSION,
      };
    }
  }

  if (missing.length > 0) throw new MessagingConfigError(missing);
  return {
    webhookSecret: env.MESSAGING_WEBHOOK_SECRET ?? null,
    sms,
    whatsapp,
    vonage: null,
    vonageWebhook,
    telnyx,
    telnyxWebhook,
  };
}
