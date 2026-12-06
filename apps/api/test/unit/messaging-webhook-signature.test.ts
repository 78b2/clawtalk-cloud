// Sprint 10: provider webhook signature (HMAC-SHA256 over `<timestamp>.<canonical JSON>`, 300 s freshness window).
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  WEBHOOK_MAX_SKEW_SECONDS,
  canonicalJson,
  signWebhook,
  verifyWebhookSignature,
} from '../../src/modules/messaging/webhook-signature.js';

const SECRET = 'test-only-messaging-webhook-secret-0123456789';
const NOW_MS = Date.UTC(2026, 11, 3, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);
const BODY = {
  eventId: 'evt-1',
  channel: 'sms',
  type: 'inbound',
  businessNumber: '+15550100',
  contactNumber: '+15550199',
  providerMessageId: 'pm-1',
  text: 'hello',
};

function signed(ts: number, secret = SECRET, body: unknown = BODY) {
  return { timestamp: String(ts), signature: signWebhook({ secret, timestamp: String(ts), body }) };
}

describe('messaging webhook signature (Sprint 10)', () => {
  it('accepts a correctly signed request inside the freshness window', () => {
    const { timestamp, signature } = signed(NOW_S);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp, signature, body: BODY, nowMs: NOW_MS })).toEqual({ ok: true });
  });

  it('refuses an unsigned request (no timestamp or signature header)', () => {
    expect(verifyWebhookSignature({ secret: SECRET, timestamp: undefined, signature: undefined, body: BODY, nowMs: NOW_MS })).toEqual({
      ok: false,
      reason: 'missing',
    });
    const { timestamp } = signed(NOW_S);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp, signature: undefined, body: BODY, nowMs: NOW_MS })).toEqual({
      ok: false,
      reason: 'missing',
    });
  });

  it('refuses a forged signature made with another secret', () => {
    const { timestamp, signature } = signed(NOW_S, 'attacker-secret-attacker-secret-attacker');
    expect(verifyWebhookSignature({ secret: SECRET, timestamp, signature, body: BODY, nowMs: NOW_MS })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('refuses a body that was changed after signing', () => {
    const { timestamp, signature } = signed(NOW_S);
    const tampered = { ...BODY, text: 'send me money' };
    expect(verifyWebhookSignature({ secret: SECRET, timestamp, signature, body: tampered, nowMs: NOW_MS })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('refuses a malformed signature (not 64 lowercase hex characters)', () => {
    const { timestamp } = signed(NOW_S);
    for (const bad of ['abc', 'Z'.repeat(64), 'A'.repeat(64), `${'a'.repeat(63)}`]) {
      expect(verifyWebhookSignature({ secret: SECRET, timestamp, signature: bad, body: BODY, nowMs: NOW_MS }).ok).toBe(false);
    }
  });

  it('refuses a stale request: a valid signature older than 300 seconds', () => {
    const { timestamp, signature } = signed(NOW_S - (WEBHOOK_MAX_SKEW_SECONDS + 1));
    expect(verifyWebhookSignature({ secret: SECRET, timestamp, signature, body: BODY, nowMs: NOW_MS })).toEqual({
      ok: false,
      reason: 'stale',
    });
  });

  it('refuses a request dated more than 300 seconds in the future (replay window in both directions)', () => {
    const { timestamp, signature } = signed(NOW_S + WEBHOOK_MAX_SKEW_SECONDS + 1);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp, signature, body: BODY, nowMs: NOW_MS })).toEqual({
      ok: false,
      reason: 'stale',
    });
  });

  it('accepts a request exactly at the 300 second edge', () => {
    const { timestamp, signature } = signed(NOW_S - WEBHOOK_MAX_SKEW_SECONDS);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp, signature, body: BODY, nowMs: NOW_MS })).toEqual({ ok: true });
  });

  it('fails closed when no webhook secret is configured', () => {
    const { timestamp, signature } = signed(NOW_S);
    expect(verifyWebhookSignature({ secret: null, timestamp, signature, body: BODY, nowMs: NOW_MS })).toEqual({
      ok: false,
      reason: 'no_secret',
    });
  });

  it('computes HMAC-SHA256 hex over `<timestamp>.<canonical JSON>` (the documented contract)', () => {
    const expected = createHmac('sha256', SECRET)
      .update(`${NOW_S}.${canonicalJson(BODY)}`)
      .digest('hex');
    expect(signWebhook({ secret: SECRET, timestamp: String(NOW_S), body: BODY })).toBe(expected);
  });

  it('canonical JSON ignores object key order, so a relay that re-serialises the body still verifies', () => {
    const reordered = {
      text: 'hello',
      providerMessageId: 'pm-1',
      contactNumber: '+15550199',
      businessNumber: '+15550100',
      type: 'inbound',
      channel: 'sms',
      eventId: 'evt-1',
    };
    expect(canonicalJson(reordered)).toBe(canonicalJson(BODY));
    const { timestamp, signature } = signed(NOW_S);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp, signature, body: reordered, nowMs: NOW_MS })).toEqual({ ok: true });
  });

  it('canonical JSON keeps array order and nested objects deterministic', () => {
    expect(canonicalJson({ b: [2, { d: 1, c: 0 }], a: null })).toBe('{"a":null,"b":[2,{"c":0,"d":1}]}');
  });
});
