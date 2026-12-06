// Sprint 12: Vonage webhook bodies become our provider envelope. The Vonage body shapes used here are from our best
// knowledge of the Messages API (not verified against a live account): message_uuid, channel, to/from {type, number},
// text (inbound) and status (status events). The envelope is then checked by the same schema as the AZID relay.
import { describe, expect, it } from 'vitest';
import { normalizeVonageEvent } from '../../src/modules/messaging/vonage-events.js';

const inbound = (over: Record<string, unknown> = {}) => ({
  message_uuid: 'mu-in-1',
  channel: 'sms',
  message_type: 'text',
  text: 'please call me back',
  to: { type: 'sms', number: '15550100' },
  from: { type: 'sms', number: '15550199' },
  timestamp: '2026-12-03T12:00:00.000Z',
  ...over,
});

const status = (over: Record<string, unknown> = {}) => ({
  message_uuid: 'mu-out-1',
  channel: 'sms',
  status: 'delivered',
  from: { type: 'sms', number: '15550100' },
  to: { type: 'sms', number: '15550199' },
  timestamp: '2026-12-03T12:00:05.000Z',
  ...over,
});

describe('Vonage event normalisation (Sprint 12)', () => {
  it('normalises an inbound SMS: the destination is ours, the sender is the customer, E.164 with a plus', () => {
    expect(normalizeVonageEvent(inbound())).toEqual({
      kind: 'envelope',
      envelope: {
        eventId: 'mu-in-1',
        channel: 'sms',
        type: 'inbound',
        businessNumber: '+15550100',
        contactNumber: '+15550199',
        providerMessageId: 'mu-in-1',
        text: 'please call me back',
      },
    });
  });

  it('normalises an inbound WhatsApp message on the whatsapp channel', () => {
    const out = normalizeVonageEvent(inbound({ channel: 'whatsapp' }));
    expect(out).toMatchObject({ kind: 'envelope', envelope: { channel: 'whatsapp', type: 'inbound' } });
  });

  it('an inbound with no text (for example a picture) is stored with an empty body', () => {
    const body = inbound();
    delete (body as Record<string, unknown>).text;
    expect(normalizeVonageEvent({ ...body, message_type: 'image' })).toMatchObject({ kind: 'envelope', envelope: { text: '' } });
  });

  it('normalises a status event: eventId is the message and the status, mapped to sent, delivered or failed', () => {
    expect(normalizeVonageEvent(status())).toEqual({
      kind: 'envelope',
      envelope: {
        eventId: 'mu-out-1:delivered',
        channel: 'sms',
        type: 'status',
        businessNumber: '+15550100',
        contactNumber: '+15550199',
        providerMessageId: 'mu-out-1',
        status: 'delivered',
      },
    });
    const mapping: Record<string, string> = {
      submitted: 'sent',
      accepted: 'sent',
      delivered: 'delivered',
      read: 'delivered',
      rejected: 'failed',
      undeliverable: 'failed',
      failed: 'failed',
      expired: 'failed',
    };
    for (const [raw, mapped] of Object.entries(mapping)) {
      expect(normalizeVonageEvent(status({ status: raw }))).toMatchObject({ kind: 'envelope', envelope: { status: mapped } });
    }
  });

  it('a repeat of the same status for the same message has the same eventId (so it is stored once)', () => {
    const a = normalizeVonageEvent(status());
    const b = normalizeVonageEvent(status());
    expect(a).toEqual(b);
    const later = normalizeVonageEvent(status({ status: 'read' }));
    expect(later).toMatchObject({ kind: 'envelope', envelope: { eventId: 'mu-out-1:read' } });
  });

  it('a failed status keeps the provider error code when it is a short code', () => {
    expect(normalizeVonageEvent(status({ status: 'failed', error: { code: 1001, reason: 'free text' } }))).toMatchObject({
      kind: 'envelope',
      envelope: { status: 'failed', errorCode: '1001' },
    });
  });

  it('a failed status drops an error code that is not a short code (never free text)', () => {
    const out = normalizeVonageEvent(status({ status: 'failed', error: { code: 'has spaces and ! marks' } }));
    expect(out).toMatchObject({ kind: 'envelope', envelope: { status: 'failed' } });
    expect(out).not.toMatchObject({ envelope: { errorCode: expect.anything() } });
  });

  it('a channel we do not serve (for example viber) is ignored, not refused', () => {
    expect(normalizeVonageEvent(inbound({ channel: 'viber_service' }))).toEqual({ kind: 'ignored' });
  });

  it('a status we do not map (for example enroute) is ignored', () => {
    expect(normalizeVonageEvent(status({ status: 'enroute' }))).toEqual({ kind: 'ignored' });
  });

  it('a body that is not a Vonage event is invalid', () => {
    expect(normalizeVonageEvent({})).toEqual({ kind: 'invalid' });
    expect(normalizeVonageEvent('a string')).toEqual({ kind: 'invalid' });
    expect(normalizeVonageEvent(inbound({ message_uuid: '' }))).toEqual({ kind: 'invalid' });
  });

  it('a party whose number is not digits (for example an alphanumeric sender) is invalid', () => {
    expect(normalizeVonageEvent(inbound({ from: { type: 'sms', number: 'Vonage' } }))).toEqual({ kind: 'invalid' });
  });
});
