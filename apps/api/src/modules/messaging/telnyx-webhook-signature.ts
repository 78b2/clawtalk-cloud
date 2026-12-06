import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import { WEBHOOK_MAX_SKEW_SECONDS, type WebhookVerdict } from './webhook-signature.js';

/**
 * Headers Telnyx sends on each messaging webhook. The signature is Ed25519 (base64) over `<timestamp>|<raw body>`, verified
 * with TELNYX_PUBLIC_KEY. The timestamp is Unix seconds. Provider-native names stay in the API, as the Vonage route does.
 */
export const TELNYX_WEBHOOK_HEADERS = {
  timestamp: 'telnyx-timestamp',
  signature: 'telnyx-signature-ed25519',
} as const;

/** DER prefix of an Ed25519 SubjectPublicKeyInfo. The 32 raw key bytes follow it. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const TIMESTAMP_RE = /^\d{1,12}$/;

/**
 * Parses the base64 Ed25519 public key from the Telnyx portal (TELNYX_PUBLIC_KEY). Returns null unless the text is exactly
 * the base64 of 32 bytes, so a malformed key is caught at boot and never reaches a verifier.
 */
export function parseTelnyxPublicKey(publicKeyBase64: string): KeyObject | null {
  const text = publicKeyBase64.trim();
  if (text === '') return null;
  const raw = Buffer.from(text, 'base64');
  if (raw.length !== ED25519_PUBLIC_KEY_BYTES || raw.toString('base64') !== text) return null;
  try {
    return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

export interface TelnyxWebhookInput {
  /** The `telnyx-signature-ed25519` header, base64. */
  readonly signature: string | undefined;
  /** The `telnyx-timestamp` header, Unix seconds. */
  readonly timestamp: string | undefined;
  /** The exact bytes Telnyx sent. The signature covers these, never a re-serialised body. */
  readonly rawBody: Buffer | string;
  /** The parsed TELNYX_PUBLIC_KEY, or null when it is not configured (fails closed). */
  readonly publicKey: KeyObject | null;
  readonly nowMs: number;
}

/**
 * Verifies one Telnyx webhook: Ed25519 over `<timestamp>|<raw body>`, then freshness. A request whose timestamp is more than
 * 300 seconds from now, in either direction, is refused as `stale`, even when correctly signed. Pure: the caller supplies
 * `nowMs`. Refusals use the same reasons as the AZID and Vonage checks, so the route logs one vocabulary.
 */
export function verifyTelnyxSignedWebhook(input: TelnyxWebhookInput): WebhookVerdict {
  if (input.publicKey === null) return { ok: false, reason: 'no_secret' };
  if (!input.signature || input.timestamp === undefined || input.timestamp === '') return { ok: false, reason: 'missing' };
  if (!TIMESTAMP_RE.test(input.timestamp)) return { ok: false, reason: 'missing' };

  const signature = Buffer.from(input.signature, 'base64');
  if (signature.length !== ED25519_SIGNATURE_BYTES) return { ok: false, reason: 'bad_signature' };
  const body = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(input.rawBody, 'utf8');
  const signedPayload = Buffer.concat([Buffer.from(`${input.timestamp}|`, 'utf8'), body]);
  if (!verify(null, signedPayload, input.publicKey, signature)) return { ok: false, reason: 'bad_signature' };

  // The signature is authentic from here on. Only now does the timestamp decide freshness.
  const skewSeconds = Math.abs(input.nowMs / 1000 - Number(input.timestamp));
  if (skewSeconds > WEBHOOK_MAX_SKEW_SECONDS) return { ok: false, reason: 'stale' };
  return { ok: true };
}
