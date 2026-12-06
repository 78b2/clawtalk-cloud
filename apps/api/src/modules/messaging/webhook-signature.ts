import { createHmac, timingSafeEqual } from 'node:crypto';

/** A webhook is accepted only when its timestamp is within this many seconds of now, in either direction. */
export const WEBHOOK_MAX_SKEW_SECONDS = 300;

export type WebhookRefusal = 'no_secret' | 'missing' | 'stale' | 'bad_signature';
export type WebhookVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: WebhookRefusal };

const SIGNATURE_RE = /^[0-9a-f]{64}$/;
const TIMESTAMP_RE = /^\d{1,12}$/;

/**
 * Deterministic JSON: object keys sorted at every depth, no whitespace, members whose value is `undefined` dropped.
 * The signature covers this form, so a relay that re-serialises the same body (in another key order) still verifies.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const members: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const member = record[key];
    if (member !== undefined) members.push(`${JSON.stringify(key)}:${canonicalJson(member)}`);
  }
  return `{${members.join(',')}}`;
}

/** HMAC-SHA256, hex, over `<timestamp>.<canonical JSON body>`. */
export function signWebhook(input: { readonly secret: string; readonly timestamp: string; readonly body: unknown }): string {
  return createHmac('sha256', input.secret)
    .update(`${input.timestamp}.${canonicalJson(input.body)}`)
    .digest('hex');
}

/**
 * Verifies one provider webhook. Fails closed: no secret, no headers, a stale or future timestamp, or a signature that
 * does not match all refuse the request. The comparison is constant-time. Pure: the caller supplies `nowMs`.
 */
export function verifyWebhookSignature(input: {
  readonly secret: string | null;
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
  readonly body: unknown;
  readonly nowMs: number;
}): WebhookVerdict {
  if (!input.secret) return { ok: false, reason: 'no_secret' };
  if (input.timestamp === undefined || input.signature === undefined) return { ok: false, reason: 'missing' };
  if (!TIMESTAMP_RE.test(input.timestamp)) return { ok: false, reason: 'missing' };

  const skewSeconds = Math.abs(input.nowMs / 1000 - Number(input.timestamp));
  if (skewSeconds > WEBHOOK_MAX_SKEW_SECONDS) return { ok: false, reason: 'stale' };

  if (!SIGNATURE_RE.test(input.signature)) return { ok: false, reason: 'bad_signature' };
  const expected = Buffer.from(signWebhook({ secret: input.secret, timestamp: input.timestamp, body: input.body }), 'hex');
  const given = Buffer.from(input.signature, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'bad_signature' };
  return { ok: true };
}
