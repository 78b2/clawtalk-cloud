import { DISPOSITION_CODES } from '@azidtalk/shared-types';
import { z } from 'zod';

/**
 * Body of `POST /dispositions`. Strict: unknown fields (a `tenantId` or free text the client invents) are refused.
 * `callbackAt` is format-checked by the rules, so a malformed time gets its own reason (task 8.7).
 */
export const recordDispositionSchema = z
  .strictObject({
    callUuid: z.uuid(),
    campaignId: z.uuid(),
    contactId: z.uuid(),
    disposition: z.enum(DISPOSITION_CODES),
    callbackAt: z.string().max(32).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.disposition === 'CALLBACK' && value.callbackAt === undefined) {
      ctx.addIssue({ code: 'custom', path: ['callbackAt'], message: 'callbackAt is required for CALLBACK' });
    }
    if (value.disposition !== 'CALLBACK' && value.callbackAt !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['callbackAt'], message: 'callbackAt is only allowed for CALLBACK' });
    }
  });

export type RecordDispositionInput = z.infer<typeof recordDispositionSchema>;
