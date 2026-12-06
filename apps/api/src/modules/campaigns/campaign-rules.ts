import { CAMPAIGN_PAUSE_SECONDS, CampaignStatus } from '@azidtalk/shared-types';
import { z } from 'zod';
import { isSafeAudioTarget } from '../routing/flow-validation.js';

/**
 * Campaign status machine (task 8.1). DONE is final. Re-entering the current status is a no-op, so a retried PATCH is safe.
 * RUNNING needs a ring target and an enabled caller ID; that check lives in the service, next to the database.
 */
const TRANSITIONS: Readonly<Record<CampaignStatus, readonly CampaignStatus[]>> = {
  DRAFT: [CampaignStatus.RUNNING, CampaignStatus.DONE],
  RUNNING: [CampaignStatus.PAUSED, CampaignStatus.DONE],
  PAUSED: [CampaignStatus.RUNNING, CampaignStatus.DONE],
  DONE: [],
};

export function canTransition(from: CampaignStatus, to: CampaignStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

/** Name, caller ID, voicemail, pause and ring target change only while the campaign is not running and not done. */
export function isConfigEditable(status: CampaignStatus): boolean {
  return status === CampaignStatus.DRAFT || status === CampaignStatus.PAUSED;
}

/** Only an unstarted or finished campaign can be deleted (its contacts go with it). */
export function isDeletable(status: CampaignStatus): boolean {
  return status === CampaignStatus.DRAFT || status === CampaignStatus.DONE;
}

/** Contact uploads are welcome until the campaign is done. */
export function acceptsUploads(status: CampaignStatus): boolean {
  return status !== CampaignStatus.DONE;
}

/** Shape of a DID as stored in `did_numbers.number` (the database CHECK). The lookup then decides whether it is ours. */
const CALLER_NUMBER_RE = /^\+?[0-9]{4,15}$/;
const CUSTOM_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

const nameSchema = z.string().trim().min(1).max(120);
const callerNumberSchema = z.string().regex(CALLER_NUMBER_RE);
const voicemailSchema = z.string().min(1).max(240).refine(isSafeAudioTarget, { message: 'unsafe audio target' });
const pauseSchema = z.number().int().min(CAMPAIGN_PAUSE_SECONDS.min).max(CAMPAIGN_PAUSE_SECONDS.max);
const uuidSchema = z.uuid();

export const createCampaignSchema = z.strictObject({
  name: nameSchema,
  callerNumber: callerNumberSchema,
  voicemailAudio: voicemailSchema,
  pauseSeconds: pauseSchema.default(CAMPAIGN_PAUSE_SECONDS.default),
  ringGroupId: uuidSchema,
});

export const updateCampaignSchema = z
  .strictObject({
    name: nameSchema.optional(),
    callerNumber: callerNumberSchema.optional(),
    voicemailAudio: voicemailSchema.optional(),
    pauseSeconds: pauseSchema.optional(),
    ringGroupId: uuidSchema.optional(),
    status: z.enum([CampaignStatus.DRAFT, CampaignStatus.RUNNING, CampaignStatus.PAUSED, CampaignStatus.DONE]).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'empty update' });

/** The column mapping of an upload. Header names are matched case-insensitively by the planner. */
export const mappingSchema = z.strictObject({
  phone: nameSchema,
  firstName: nameSchema.optional(),
  lastName: nameSchema.optional(),
  custom: z
    .record(z.string().regex(CUSTOM_KEY_RE), nameSchema)
    .refine((o) => Object.keys(o).length <= 20, { message: 'at most 20 custom fields' })
    .optional(),
});

export const addDncSchema = z.strictObject({ phone: z.string().min(1).max(40) });
