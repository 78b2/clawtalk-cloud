import { MESSAGE_BODY_MAX_CHARS } from '@azidtalk/shared-types';
import { z } from 'zod';

const PHONE = /^\+?[0-9]{4,15}$/;

const fitsBody = (value: string): boolean => [...value].length <= MESSAGE_BODY_MAX_CHARS;

/**
 * One provider webhook event, after the signature check. Strict: unknown keys are refused. An inbound carries `text`
 * (possibly empty) and no status. A status carries `status` and no text.
 */
export const providerEnvelopeSchema = z
  .strictObject({
    eventId: z.string().min(1).max(128),
    channel: z.enum(['sms', 'whatsapp']),
    type: z.enum(['inbound', 'status']),
    businessNumber: z.string().regex(PHONE),
    contactNumber: z.string().regex(PHONE),
    providerMessageId: z.string().min(1).max(128),
    text: z.string().refine(fitsBody, { message: 'too long' }).optional(),
    status: z.enum(['sent', 'delivered', 'failed']).optional(),
    errorCode: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9_]+$/i)
      .optional(),
  })
  .superRefine((event, ctx) => {
    if (event.type === 'inbound') {
      if (event.text === undefined) ctx.addIssue({ code: 'custom', path: ['text'], message: 'required for inbound' });
      if (event.status !== undefined) ctx.addIssue({ code: 'custom', path: ['status'], message: 'not allowed for inbound' });
    } else {
      if (event.status === undefined) ctx.addIssue({ code: 'custom', path: ['status'], message: 'required for status' });
      if (event.text !== undefined) ctx.addIssue({ code: 'custom', path: ['text'], message: 'not allowed for status' });
    }
  });

/** POST /inbox/conversations/:id/messages: free text, or a template from the closed list (never both). */
export const sendMessageSchema = z.union([
  z.strictObject({
    text: z.string().min(1).refine(fitsBody, { message: 'too long' }),
  }),
  z.strictObject({
    templateId: z.string().min(1).max(64),
    variables: z.array(z.string().max(MESSAGE_BODY_MAX_CHARS)).max(10).optional(),
  }),
]);

/** PATCH /inbox/conversations/:id: assign (uuid, or null to unassign) and/or set the status. At least one field. */
export const patchConversationSchema = z
  .strictObject({
    assignedUserId: z.uuid().nullable().optional(),
    status: z.enum(['OPEN', 'CLOSED']).optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, { message: 'empty patch' });

/** GET /inbox/conversations: an optional status filter. */
export const listConversationsQuerySchema = z.strictObject({
  status: z.enum(['OPEN', 'CLOSED']).optional(),
});

export type SendMessageBody = z.infer<typeof sendMessageSchema>;
export type PatchConversationBody = z.infer<typeof patchConversationSchema>;
export type ProviderEnvelope = z.infer<typeof providerEnvelopeSchema>;
