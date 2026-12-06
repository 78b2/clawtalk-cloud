// Sprint 10: request and webhook body schemas. Strict: unknown keys and mixed send shapes are refused.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { patchConversationSchema, providerEnvelopeSchema, sendMessageSchema } from '../../src/modules/messaging/messaging.schemas.js';

const inbound = {
  eventId: 'evt-1',
  channel: 'sms',
  type: 'inbound',
  businessNumber: '+15550100',
  contactNumber: '+15550199',
  providerMessageId: 'pm-1',
  text: 'hello',
};
const status = {
  eventId: 'evt-2',
  channel: 'whatsapp',
  type: 'status',
  businessNumber: '+15550100',
  contactNumber: '+15550199',
  providerMessageId: 'pm-1',
  status: 'failed',
  errorCode: 'undeliverable',
};

describe('provider webhook envelope (Sprint 10)', () => {
  it('accepts a valid inbound and a valid status event', () => {
    expect(providerEnvelopeSchema.safeParse(inbound).success).toBe(true);
    expect(providerEnvelopeSchema.safeParse(status).success).toBe(true);
  });

  it('accepts an empty inbound text (a message with no body)', () => {
    expect(providerEnvelopeSchema.safeParse({ ...inbound, text: '' }).success).toBe(true);
  });

  it('refuses an inbound without text, a status without status, and unknown keys', () => {
    const noText: Record<string, unknown> = { ...inbound };
    delete noText.text;
    expect(providerEnvelopeSchema.safeParse(noText).success).toBe(false);
    const noStatus: Record<string, unknown> = { ...status };
    delete noStatus.status;
    expect(providerEnvelopeSchema.safeParse(noStatus).success).toBe(false);
    expect(providerEnvelopeSchema.safeParse({ ...inbound, extra: 1 }).success).toBe(false);
  });

  it('refuses a status event that carries a body, and an inbound that carries a status', () => {
    expect(providerEnvelopeSchema.safeParse({ ...status, text: 'x' }).success).toBe(false);
    expect(providerEnvelopeSchema.safeParse({ ...inbound, status: 'sent' }).success).toBe(false);
  });

  it('refuses a body over 1600 characters (code points)', () => {
    expect(providerEnvelopeSchema.safeParse({ ...inbound, text: 'a'.repeat(1600) }).success).toBe(true);
    expect(providerEnvelopeSchema.safeParse({ ...inbound, text: 'a'.repeat(1601) }).success).toBe(false);
    expect(providerEnvelopeSchema.safeParse({ ...inbound, text: '😀'.repeat(1601) }).success).toBe(false);
  });

  it('refuses a non-E.164-like number, an unknown channel and an unknown status word', () => {
    expect(providerEnvelopeSchema.safeParse({ ...inbound, contactNumber: 'alice' }).success).toBe(false);
    expect(providerEnvelopeSchema.safeParse({ ...inbound, channel: 'telegram' }).success).toBe(false);
    expect(providerEnvelopeSchema.safeParse({ ...status, status: 'read' }).success).toBe(false);
  });

  it('refuses an empty event id', () => {
    expect(providerEnvelopeSchema.safeParse({ ...inbound, eventId: '' }).success).toBe(false);
  });
});

describe('send message body (Sprint 10)', () => {
  it('accepts free text and a template from the list with variables', () => {
    expect(sendMessageSchema.safeParse({ text: 'hi' }).success).toBe(true);
    expect(sendMessageSchema.safeParse({ templateId: 'callback_request', variables: ['Ana'] }).success).toBe(true);
    expect(sendMessageSchema.safeParse({ templateId: 'callback_request' }).success).toBe(true);
  });

  it('refuses empty text, text over the limit, and a text plus template mix', () => {
    expect(sendMessageSchema.safeParse({ text: '' }).success).toBe(false);
    expect(sendMessageSchema.safeParse({ text: 'a'.repeat(1601) }).success).toBe(false);
    expect(sendMessageSchema.safeParse({ text: 'hi', templateId: 'callback_request' }).success).toBe(false);
    expect(sendMessageSchema.safeParse({}).success).toBe(false);
  });

  it('refuses more than 10 template variables and unknown keys', () => {
    expect(sendMessageSchema.safeParse({ templateId: 'callback_request', variables: Array(11).fill('x') }).success).toBe(false);
    expect(sendMessageSchema.safeParse({ text: 'hi', priority: 'high' }).success).toBe(false);
  });
});

describe('conversation patch (Sprint 10)', () => {
  it('accepts assign (uuid or null) and status, and refuses an empty patch', () => {
    expect(patchConversationSchema.safeParse({ assignedUserId: randomUUID() }).success).toBe(true);
    expect(patchConversationSchema.safeParse({ assignedUserId: null }).success).toBe(true);
    expect(patchConversationSchema.safeParse({ status: 'CLOSED' }).success).toBe(true);
    expect(patchConversationSchema.safeParse({}).success).toBe(false);
  });

  it('refuses a non-uuid assignee, an unknown status and unknown keys', () => {
    expect(patchConversationSchema.safeParse({ assignedUserId: 'agent-1' }).success).toBe(false);
    expect(patchConversationSchema.safeParse({ status: 'ARCHIVED' }).success).toBe(false);
    expect(patchConversationSchema.safeParse({ status: 'OPEN', tenantId: randomUUID() }).success).toBe(false);
  });
});
