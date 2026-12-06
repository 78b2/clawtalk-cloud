// Sprint 12 (Telnyx): reading a Telnyx messaging webhook into the AZID envelope. The event id is Telnyx's `data.id`
// (the documented deduplication key). Receipts map from `to[0].status`. Anything we do not serve is `ignored`, and a body
// that is not a Telnyx event is `invalid`.
import { describe, expect, it } from 'vitest';
import { normalizeTelnyxEvent } from '../../src/modules/messaging/telnyx-events.js';

const CUSTOMER = '+13125550001';
const OUR_DID = '+17735550002';

function event(eventType: string, payload: Record<string, unknown>, id = 'evt-1') {
  return {
    data: { record_type: 'event', event_type: eventType, id, occurred_at: '2026-12-03T12:00:00.000+00:00', payload },
    meta: { attempt: 1, delivered_to: 'https://example.com/webhooks' },
  };
}

const inbound = (over: Record<string, unknown> = {}, type = 'SMS') =>
  event('message.received', {
    id: 'msg-in-1',
    direction: 'inbound',
    type,
    from: { phone_number: CUSTOMER, carrier: 'T-Mobile USA', line_type: 'long_code' },
    to: [{ phone_number: OUR_DID, status: 'webhook_delivered' }],
    text: 'hello from the customer',
    errors: [],
    ...over,
  });

const receipt = (eventType: string, toStatus: string, over: Record<string, unknown> = {}) =>
  event(eventType, {
    id: 'msg-out-1',
    direction: 'outbound',
    type: 'SMS',
    from: { phone_number: OUR_DID, carrier: 'Telnyx' },
    to: [{ phone_number: CUSTOMER, status: toStatus }],
    errors: [],
    ...over,
  });

describe('Telnyx inbound events (Sprint 12)', () => {
  it('reads an inbound SMS: our DID is `to`, the customer is `from`, the text is kept', () => {
    expect(normalizeTelnyxEvent(inbound())).toEqual({
      kind: 'envelope',
      envelope: {
        eventId: 'evt-1',
        channel: 'sms',
        type: 'inbound',
        businessNumber: OUR_DID,
        contactNumber: CUSTOMER,
        providerMessageId: 'msg-in-1',
        text: 'hello from the customer',
      },
    });
  });

  it('reads an inbound WhatsApp message as the whatsapp channel', () => {
    const result = normalizeTelnyxEvent(inbound({}, 'WHATSAPP'));
    expect(result).toMatchObject({ kind: 'envelope', envelope: { channel: 'whatsapp', type: 'inbound' } });
  });

  it('keeps an empty inbound text as an empty string, not a missing field', () => {
    const result = normalizeTelnyxEvent(inbound({ text: undefined }));
    expect(result).toMatchObject({ kind: 'envelope', envelope: { text: '' } });
  });

  it('ignores an inbound event whose direction is outbound', () => {
    expect(normalizeTelnyxEvent(inbound({ direction: 'outbound' }))).toEqual({ kind: 'ignored' });
  });
});

describe('Telnyx delivery receipts (Sprint 12)', () => {
  it('maps a sent receipt to status sent, with our DID as `from` and the customer as `to`', () => {
    expect(normalizeTelnyxEvent(receipt('message.sent', 'sent'))).toEqual({
      kind: 'envelope',
      envelope: {
        eventId: 'evt-1',
        channel: 'sms',
        type: 'status',
        businessNumber: OUR_DID,
        contactNumber: CUSTOMER,
        providerMessageId: 'msg-out-1',
        status: 'sent',
      },
    });
  });

  it('maps a delivered receipt to status delivered', () => {
    const result = normalizeTelnyxEvent(receipt('message.finalized', 'delivered'));
    expect(result).toMatchObject({ kind: 'envelope', envelope: { type: 'status', status: 'delivered' } });
  });

  it('maps sending_failed and delivery_failed to failed, with the first short error code', () => {
    const sendingFailed = normalizeTelnyxEvent(receipt('message.finalized', 'sending_failed', { errors: [{ code: '40300', title: 'x' }] }));
    expect(sendingFailed).toMatchObject({ kind: 'envelope', envelope: { status: 'failed', errorCode: '40300' } });
    const deliveryFailed = normalizeTelnyxEvent(receipt('message.finalized', 'delivery_failed'));
    expect(deliveryFailed).toMatchObject({ kind: 'envelope', envelope: { status: 'failed' } });
    expect(deliveryFailed).not.toMatchObject({ envelope: { errorCode: expect.anything() } });
  });

  it('drops an error code that is not a short word, but still records the failure', () => {
    const result = normalizeTelnyxEvent(receipt('message.finalized', 'delivery_failed', { errors: [{ code: 'bad code; drop table' }] }));
    expect(result.kind).toBe('envelope');
    if (result.kind !== 'envelope') throw new Error('expected an envelope');
    expect(result.envelope).toMatchObject({ status: 'failed' });
    expect(result.envelope).not.toHaveProperty('errorCode');
  });

  it('never carries a body on a receipt', () => {
    const result = normalizeTelnyxEvent(receipt('message.finalized', 'delivered', { text: 'private body' }));
    expect(result.kind).toBe('envelope');
    if (result.kind !== 'envelope') throw new Error('expected an envelope');
    expect(result.envelope).not.toHaveProperty('text');
  });

  it('ignores queued, sending and delivery_unconfirmed, which this API does not track', () => {
    for (const status of ['queued', 'sending', 'delivery_unconfirmed', 'webhook_delivered']) {
      expect(normalizeTelnyxEvent(receipt('message.finalized', status))).toEqual({ kind: 'ignored' });
    }
  });

  it('ignores an outbound receipt whose direction is inbound', () => {
    expect(normalizeTelnyxEvent(receipt('message.finalized', 'delivered', { direction: 'inbound' }))).toEqual({ kind: 'ignored' });
  });
});

describe('Telnyx events this API does not serve (Sprint 12)', () => {
  it('ignores MMS and RCS messages', () => {
    expect(normalizeTelnyxEvent(inbound({}, 'MMS'))).toEqual({ kind: 'ignored' });
    expect(normalizeTelnyxEvent(inbound({}, 'RCS'))).toEqual({ kind: 'ignored' });
  });

  it('ignores an event type that is not a message event', () => {
    expect(normalizeTelnyxEvent(event('call.initiated', { id: 'call-1' }))).toEqual({ kind: 'ignored' });
  });
});

describe('Telnyx bodies that are not events (Sprint 12)', () => {
  it('refuses a body that is not a Telnyx event (invalid)', () => {
    expect(normalizeTelnyxEvent({ hello: 'world' })).toEqual({ kind: 'invalid' });
    expect(normalizeTelnyxEvent(null)).toEqual({ kind: 'invalid' });
    expect(normalizeTelnyxEvent('a string')).toEqual({ kind: 'invalid' });
  });

  it('refuses a served event whose number is not a phone number (invalid, not stored)', () => {
    expect(normalizeTelnyxEvent(inbound({ from: { phone_number: 'ACME-SENDER' } }))).toEqual({ kind: 'invalid' });
  });

  it('refuses a served event with no recipient list', () => {
    expect(normalizeTelnyxEvent(inbound({ to: [] }))).toEqual({ kind: 'invalid' });
  });
});
