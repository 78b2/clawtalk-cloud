/**
 * Omnichannel messaging contracts (Sprint 10): SMS and WhatsApp conversations, the inbox REST API, the provider
 * webhook envelope and the `inbox.message` realtime event. Types and constants only.
 *
 * Message bodies never appear on /realtime or in logs: the event carries identifiers, and agents fetch the thread
 * over REST (GET /inbox/conversations/:id/messages).
 */

export const MESSAGING_CHANNELS = ['SMS', 'WHATSAPP'] as const;
export type MessagingChannel = (typeof MESSAGING_CHANNELS)[number];

export const CONVERSATION_STATUSES = ['OPEN', 'CLOSED'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export const MESSAGE_DIRECTIONS = ['INBOUND', 'OUTBOUND'] as const;
export type MessageDirection = (typeof MESSAGE_DIRECTIONS)[number];

/** RECEIVED is inbound only. QUEUED, SENT, DELIVERED and FAILED are outbound only. */
export const MESSAGE_STATUSES = ['RECEIVED', 'QUEUED', 'SENT', 'DELIVERED', 'FAILED'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** Hard limit on one message body, counted in Unicode code points (not UTF-16 units). */
export const MESSAGE_BODY_MAX_CHARS = 1600;

/** WhatsApp customer-service window: free-form replies are allowed for this long after the customer's last message. */
export const WHATSAPP_SERVICE_WINDOW_HOURS = 24;

export interface WhatsAppTemplateDefinition {
  /** The approved Meta template name. The user supplies the approved names (see the Sprint 10 vault note). */
  readonly id: string;
  readonly language: string;
  /** Number of `{{n}}` placeholders, numbered from 1. */
  readonly paramCount: number;
  /** Body text with `{{1}}`..`{{n}}` placeholders. Must match the approved Meta template body. */
  readonly text: string;
}

/**
 * The closed list of WhatsApp templates an agent may send. Outside the 24-hour window this is the only way to write
 * to a WhatsApp contact. Adding an entry is a code change, so the list never comes from free text.
 * These texts are placeholders until the matching templates are approved in Meta Business Manager.
 */
export const WHATSAPP_TEMPLATES: readonly WhatsAppTemplateDefinition[] = [
  {
    id: 'appointment_reminder',
    language: 'en_US',
    paramCount: 2,
    text: 'Hello {{1}}, this is a reminder of your appointment on {{2}}.',
  },
  {
    id: 'callback_request',
    language: 'en_US',
    paramCount: 1,
    text: 'Hello {{1}}, we tried to reach you. Please reply to this message or call us back.',
  },
];

export interface ConversationRecord {
  readonly id: string;
  readonly channel: MessagingChannel;
  readonly contactNumber: string;
  /** The tenant number (DID) the conversation runs on. */
  readonly businessNumber: string;
  readonly status: ConversationStatus;
  readonly assignedUserId: string | null;
  readonly lastInboundAt: string | null;
  readonly lastMessageAt: string;
  /** True when a free-form body may be sent now: always for SMS, WhatsApp only inside the 24-hour window. */
  readonly canSendFreeText: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MessageRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly channel: MessagingChannel;
  readonly direction: MessageDirection;
  readonly status: MessageStatus;
  readonly body: string;
  readonly templateId: string | null;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Body of POST /inbox/conversations/:id/messages: free text, or a template from the closed list. Never both. */
export type SendMessageRequest = { readonly text: string } | { readonly templateId: string; readonly variables?: readonly string[] };

/** Body of PATCH /inbox/conversations/:id: assign (a user id, or null to unassign) and/or set the status. */
export interface PatchConversationRequest {
  readonly assignedUserId?: string | null;
  readonly status?: ConversationStatus;
}

/** socket.io event name on `/realtime` for a new inbound message or an applied delivery-status change. */
export const INBOX_MESSAGE_EVENT = 'inbox.message' as const;

/** Payload of `inbox.message`: identifiers only, never the message body. */
export interface InboxMessageEvent {
  readonly conversationId: string;
  readonly messageId: string;
  readonly channel: MessagingChannel;
  readonly direction: MessageDirection;
  readonly status: MessageStatus;
  readonly assignedUserId: string | null;
}

/**
 * Headers of POST /inbox/webhooks/:channel. The signature is HMAC-SHA256 (hex) over `<timestamp>.<canonical JSON body>`,
 * keyed by MESSAGING_WEBHOOK_SECRET. Requests older or newer than 300 s are refused.
 */
export const MESSAGING_WEBHOOK_HEADERS = {
  timestamp: 'x-azid-timestamp',
  signature: 'x-azid-signature',
} as const;
/** Body of POST /inbox/webhooks/:channel: one provider event, normalised by the relay. */
export interface ProviderWebhookEnvelope {
  /** Provider event id. Unique per channel: a repeat is stored once. */
  readonly eventId: string;
  readonly channel: 'sms' | 'whatsapp';
  readonly type: 'inbound' | 'status';
  /** Our number (the DID the message was sent to, or from). */
  readonly businessNumber: string;
  /** The customer's number. */
  readonly contactNumber: string;
  readonly providerMessageId: string;
  /** Inbound only: the customer's text (may be empty). */
  readonly text?: string;
  /** Status only. */
  readonly status?: 'sent' | 'delivered' | 'failed';
  /** Status `failed` only: a short provider error code, never free text. */
  readonly errorCode?: string;
}

export interface ProviderWebhookResponse {
  readonly status: 'accepted' | 'duplicate' | 'ignored';
}
