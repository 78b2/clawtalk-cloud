import { z } from 'zod';
import { type ProviderEnvelope, providerEnvelopeSchema } from './messaging.schemas.js';

/**
 * Result of reading one Telnyx messaging webhook body.
 * - `envelope`: a valid event we store (an inbound SMS or WhatsApp message, or a receipt for one of our messages).
 * - `ignored`: well-formed, but not something this API serves (MMS, RCS, another event type, or a status we do not track).
 *   Answered 200 so Telnyx does not retry it.
 * - `invalid`: not a Telnyx message event at all, or a served event with a malformed number. Answered 400.
 */
export type TelnyxNormalization =
  { readonly kind: 'envelope'; readonly envelope: ProviderEnvelope } | { readonly kind: 'ignored' } | { readonly kind: 'invalid' };

/** Telnyx payload `type` values this API serves, mapped to our channel words. */
const SERVED_TYPES: ReadonlyMap<string, 'sms' | 'whatsapp'> = new Map([
  ['SMS', 'sms'],
  ['WHATSAPP', 'whatsapp'],
]);

/** Telnyx `to[].status` values mapped to the three receipts this API tracks. Anything else is ignored. */
const STATUS_MAP: ReadonlyMap<string, 'sent' | 'delivered' | 'failed'> = new Map([
  ['sent', 'sent'],
  ['delivered', 'delivered'],
  ['sending_failed', 'failed'],
  ['delivery_failed', 'failed'],
]);

const SHORT_CODE = /^[a-z0-9_]{1,64}$/i;

/** The event envelope. The payload is read only for the message events this API serves (see below). */
const telnyxEnvelope = z
  .object({
    data: z
      .object({
        event_type: z.string().min(1).max(64),
        id: z.string().min(1).max(128),
        payload: z.unknown(),
      })
      .passthrough(),
  })
  .passthrough();

const MESSAGE_EVENTS: ReadonlySet<string> = new Set(['message.received', 'message.sent', 'message.finalized']);

/** The message payload. Only the fields this reader needs. Telnyx sends more, and the passthrough keeps it out of our envelope. */
const telnyxMessage = z
  .object({
    id: z.string().min(1).max(128),
    direction: z.string().min(1).max(16),
    type: z.string().min(1).max(32),
    from: z.object({ phone_number: z.string().min(1).max(32) }).passthrough(),
    to: z.array(z.object({ phone_number: z.string().min(1).max(32), status: z.string().max(64).optional() }).passthrough()),
    text: z.string().optional(),
    errors: z.array(z.object({ code: z.union([z.string(), z.number()]).optional() }).passthrough()).optional(),
  })
  .passthrough();

const digitsOnly = (number: string): string => number.replace(/^\+/, '');

/**
 * Reads a Telnyx messaging webhook into our envelope. The event id is Telnyx's `data.id`, the key Telnyx documents for
 * deduplication. An inbound is `message.received` with direction `inbound`: `to[0]` is our number and `from` is the customer.
 * A receipt is `message.sent` or `message.finalized` with direction `outbound`: `from` is our number, `to[0]` is the
 * customer, and `to[0].status` gives the receipt. Pure. The result is checked by the same strict schema as the AZID relay.
 */
export function normalizeTelnyxEvent(body: unknown): TelnyxNormalization {
  const envelope = telnyxEnvelope.safeParse(body);
  if (!envelope.success) return { kind: 'invalid' };
  const event = envelope.data.data;
  if (!MESSAGE_EVENTS.has(event.event_type)) return { kind: 'ignored' };

  const message = telnyxMessage.safeParse(event.payload);
  if (!message.success) return { kind: 'invalid' };
  const payload = message.data;

  const channel = SERVED_TYPES.get(payload.type.toUpperCase());
  if (channel === undefined) return { kind: 'ignored' };
  const recipient = payload.to[0];

  if (event.event_type === 'message.received') {
    if (payload.direction !== 'inbound') return { kind: 'ignored' };
    if (recipient === undefined) return { kind: 'invalid' };
    return checked({
      eventId: event.id,
      channel,
      type: 'inbound',
      businessNumber: `+${digitsOnly(recipient.phone_number)}`,
      contactNumber: `+${digitsOnly(payload.from.phone_number)}`,
      providerMessageId: payload.id,
      text: payload.text ?? '',
    });
  }

  if (event.event_type === 'message.sent' || event.event_type === 'message.finalized') {
    if (payload.direction !== 'outbound') return { kind: 'ignored' };
    if (recipient === undefined) return { kind: 'invalid' };
    const mapped = STATUS_MAP.get(recipient.status ?? '');
    if (mapped === undefined) return { kind: 'ignored' };
    const errorCode = payload.errors?.[0]?.code;
    const code = errorCode === undefined ? undefined : String(errorCode);
    return checked({
      eventId: event.id,
      channel,
      type: 'status',
      businessNumber: `+${digitsOnly(payload.from.phone_number)}`,
      contactNumber: `+${digitsOnly(recipient.phone_number)}`,
      providerMessageId: payload.id,
      status: mapped,
      ...(mapped === 'failed' && code !== undefined && SHORT_CODE.test(code) ? { errorCode: code } : {}),
    });
  }

  return { kind: 'ignored' };
}

function checked(candidate: unknown): TelnyxNormalization {
  const envelope = providerEnvelopeSchema.safeParse(candidate);
  return envelope.success ? { kind: 'envelope', envelope: envelope.data } : { kind: 'invalid' };
}
