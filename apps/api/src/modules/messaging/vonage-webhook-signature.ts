import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { WEBHOOK_MAX_SKEW_SECONDS, type WebhookVerdict } from './webhook-signature.js';

/**
 * Vonage signed webhooks (Messages API). The Authorization header carries an HS256 JWT signed with the account's
 * signature secret. Its claims: `iss` ("Vonage"), `iat`, `jti`, `api_key` (which account secret signed it) and
 * `payload_hash` (SHA-256 hex of the raw request body). Messages API webhooks always use SHA-256.
 */
const BEARER_RE = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]*)$/;
const VONAGE_ISSUER = 'Vonage';

export interface VonageWebhookInput {
  /** The raw Authorization header. Absent or empty means unsigned. */
  readonly authorization: string | undefined;
  /** The exact bytes Vonage sent. The payload hash is computed over these, never over a re-serialised body. */
  readonly rawBody: Buffer | string;
  /** VONAGE_SIGNATURE_SECRET. Null or empty fails closed. */
  readonly signatureSecret: string | null;
  /** VONAGE_API_KEY when configured: the token's `api_key` must match it. Null skips the check. */
  readonly apiKey: string | null;
  readonly nowMs: number;
}

function jsonPart(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function equalBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Verifies one Vonage signed webhook. Order: header shape and alg (HS256 only, so `none` and RS256 confusion are refused),
 * then the HMAC, then the claims (issuer, jti, account key, body hash), then freshness. Pure: the caller supplies `nowMs`.
 * Refusals use the same reasons as the AZID HMAC check, so the route logs one vocabulary.
 */
export function verifyVonageSignedWebhook(input: VonageWebhookInput): WebhookVerdict {
  if (!input.signatureSecret) return { ok: false, reason: 'no_secret' };
  if (input.authorization === undefined || input.authorization === '') return { ok: false, reason: 'missing' };
  const match = BEARER_RE.exec(input.authorization);
  const headerPart = match?.[1];
  const claimsPart = match?.[2];
  const signaturePart = match?.[3];
  if (headerPart === undefined || claimsPart === undefined || signaturePart === undefined) return { ok: false, reason: 'bad_signature' };

  const header = jsonPart(headerPart);
  const claims = jsonPart(claimsPart);
  if (header === null || claims === null || header.alg !== 'HS256') return { ok: false, reason: 'bad_signature' };

  const expected = createHmac('sha256', input.signatureSecret).update(`${headerPart}.${claimsPart}`).digest();
  if (!equalBytes(Buffer.from(signaturePart, 'base64url'), expected)) return { ok: false, reason: 'bad_signature' };

  // The signature is authentic from here on. The claims still have to say what we expect.
  if (claims.iss !== VONAGE_ISSUER) return { ok: false, reason: 'bad_signature' };
  if (typeof claims.jti !== 'string' || claims.jti === '') return { ok: false, reason: 'bad_signature' };
  if (input.apiKey !== null && claims.api_key !== input.apiKey) return { ok: false, reason: 'bad_signature' };
  if (typeof claims.payload_hash !== 'string' || !/^[0-9a-f]{64}$/.test(claims.payload_hash)) return { ok: false, reason: 'bad_signature' };
  const bodyHash = createHash('sha256').update(input.rawBody).digest();
  if (!equalBytes(Buffer.from(claims.payload_hash, 'hex'), bodyHash)) return { ok: false, reason: 'bad_signature' };

  if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)) return { ok: false, reason: 'bad_signature' };
  const nowSeconds = input.nowMs / 1000;
  if (Math.abs(nowSeconds - claims.iat) > WEBHOOK_MAX_SKEW_SECONDS) return { ok: false, reason: 'stale' };
  if (claims.exp !== undefined) {
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return { ok: false, reason: 'bad_signature' };
    if (nowSeconds > claims.exp) return { ok: false, reason: 'stale' };
  }
  return { ok: true };
}
