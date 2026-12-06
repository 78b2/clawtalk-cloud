import { z } from 'zod';
import { type ProviderEnvelope, providerEnvelopeSchema } from './messaging.schemas.js';

/**
 * Result of reading one Vonage webhook body.
 * - `envelope`: a valid event we store (inbound, or a status change for one of our messages).
 * - `ignored`: well-formed, but not something this API serves (another channel, or a status we do not track). Answered 200
 *   so Vonage does not retry it.
 * - `invalid`: not a Vonage event at all. Answered 400.
 */
export type VonageNormalization =
  { readonly kind: 'envelope'; readonly envelope: ProviderEnvelope } | { readonly kind: 'ignored' } | { readonly kind: 'invalid' };

/** Channels this API serves. Vonage also sends viber, messenger and others, which are ignored. */
const SERVED_CHANNELS: ReadonlyMap<string, 'sms' | 'whatsapp'> = new Map([
  ['sms', 'sms'],
  ['whatsapp', 'whatsapp'],
]);

/** Vonage message statuses mapped to the three receipts this API tracks. Anything else is ignored. */
const STATUS_MAP: ReadonlyMap<string, 'sent' | 'delivered' | 'failed'> = new Map([
  ['submitted', 'sent'],
  ['accepted', 'sent'],
  ['delivered', 'delivered'],
  ['read', 'delivered'],
  ['rejected', 'failed'],
  ['undeliverable', 'failed'],
  ['failed', 'failed'],
  ['expired', 'failed'],
]);

const SHORT_CODE = /^[a-z0-9_]{1,64}$/i;

/** A party is `{ type, number }`. The number is digits, optionally with a plus, and is stored with a plus. */
const party = z.object({
  type: z.string().optional(),
  number: z.string().regex(/^\+?[0-9]{4,15}$/),
});

const vonageEvent = z
  .object({
    message_uuid: z.string().min(1).max(128),
    channel: z.string().min(1).max(32),
    from: party,
    to: party,
    status: z.string().min(1).max(32).optional(),
    text: z.string().optional(),
    error: z
      .object({ code: z.union([z.string(), z.number()]).optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const digitsOnly = (number: string): string => number.replace(/^\+/, '');

/**
 * Reads a Vonage Messages webhook body into our envelope. The event id is the Vonage message uuid for an inbound, and
 * the uuid plus the status for a receipt, so a repeat of the same event is stored once and a new state is a new event.
 * Pure. The result is checked by the same strict schema as the AZID relay.
 */
export function normalizeVonageEvent(body: unknown): VonageNormalization {
  const parsed = vonageEvent.safeParse(body);
  if (!parsed.success) return { kind: 'invalid' };
  const event = parsed.data;

  const channel = SERVED_CHANNELS.get(event.channel);
  if (channel === undefined) return { kind: 'ignored' };

  if (event.status === undefined) {
    // Inbound: `to` is our number, `from` is the customer.
    return checked({
      eventId: event.message_uuid,
      channel,
      type: 'inbound',
      businessNumber: `+${digitsOnly(event.to.number)}`,
      contactNumber: `+${digitsOnly(event.from.number)}`,
      providerMessageId: event.message_uuid,
      text: event.text ?? '',
    });
  }

  // Status: `from` is our number, `to` is the customer. The receipt refers to our outbound message by its uuid.
  const mapped = STATUS_MAP.get(event.status);
  if (mapped === undefined) return { kind: 'ignored' };
  const errorCode = event.error?.code === undefined ? undefined : String(event.error.code);
  return checked({
    eventId: `${event.message_uuid}:${event.status}`,
    channel,
    type: 'status',
    businessNumber: `+${digitsOnly(event.from.number)}`,
    contactNumber: `+${digitsOnly(event.to.number)}`,
    providerMessageId: event.message_uuid,
    status: mapped,
    ...(mapped === 'failed' && errorCode !== undefined && SHORT_CODE.test(errorCode) ? { errorCode } : {}),
  });
}

function checked(candidate: unknown): VonageNormalization {
  const envelope = providerEnvelopeSchema.safeParse(candidate);
  return envelope.success ? { kind: 'envelope', envelope: envelope.data } : { kind: 'invalid' };
}
