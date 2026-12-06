// Sprint 8 task 8.1: campaign rules (status transitions, editability, validation, closed voicemail list).
import { CAMPAIGN_VOICEMAIL_PROMPTS, CampaignStatus } from '@azidtalk/shared-types';
import { describe, expect, it } from 'vitest';
import { canTransition, createCampaignSchema, isConfigEditable, updateCampaignSchema, mappingSchema } from '../../src/modules/campaigns/campaign-rules.js';
import { isSafeAudioTarget } from '../../src/modules/routing/flow-validation.js';

const RING = '7b0c2f3e-1d4a-4c8e-9f10-2a3b4c5d6e7f';
const valid = {
  name: 'Spring outreach',
  callerNumber: '+15550100',
  voicemailAudio: CAMPAIGN_VOICEMAIL_PROMPTS[0].value,
  ringGroupId: RING,
};

describe('8.1 campaign status transitions', () => {
  it.each([
    [CampaignStatus.DRAFT, CampaignStatus.RUNNING, true],
    [CampaignStatus.DRAFT, CampaignStatus.DONE, true],
    [CampaignStatus.DRAFT, CampaignStatus.PAUSED, false],
    [CampaignStatus.RUNNING, CampaignStatus.PAUSED, true],
    [CampaignStatus.RUNNING, CampaignStatus.DONE, true],
    [CampaignStatus.RUNNING, CampaignStatus.DRAFT, false],
    [CampaignStatus.PAUSED, CampaignStatus.RUNNING, true],
    [CampaignStatus.PAUSED, CampaignStatus.DRAFT, false],
    [CampaignStatus.DONE, CampaignStatus.RUNNING, false],
    [CampaignStatus.DONE, CampaignStatus.DRAFT, false],
    [CampaignStatus.RUNNING, CampaignStatus.RUNNING, true],
  ] as const)('%s -> %s allowed=%s', (from, to, allowed) => {
    expect(canTransition(from, to)).toBe(allowed);
  });

  it('allows configuration edits only while DRAFT or PAUSED', () => {
    expect(isConfigEditable(CampaignStatus.DRAFT)).toBe(true);
    expect(isConfigEditable(CampaignStatus.PAUSED)).toBe(true);
    expect(isConfigEditable(CampaignStatus.RUNNING)).toBe(false);
    expect(isConfigEditable(CampaignStatus.DONE)).toBe(false);
  });
});

describe('8.1 campaign validation', () => {
  it('accepts a complete campaign and defaults the pause to 5 seconds', () => {
    const parsed = createCampaignSchema.parse(valid);
    expect(parsed.pauseSeconds).toBe(5);
  });

  it.each([2, 31, 0, 1.5])('refuses a pause of %s seconds (3 to 30 only)', (pauseSeconds) => {
    expect(createCampaignSchema.safeParse({ ...valid, pauseSeconds }).success).toBe(false);
  });

  it.each(['abc', '', '+1 555 0100', '+15550100; rm -rf /', '12'])('refuses the caller id %j (must look like a DID)', (callerNumber) => {
    expect(createCampaignSchema.safeParse({ ...valid, callerNumber }).success).toBe(false);
  });

  it.each([
    'tone_stream://${api(rm -rf /)}',
    'tone_stream://%(500,0,800) extra',
    '/var/lib/freeswitch/recordings/x.wav',
    'tone_stream://%(500,0,800)"',
  ])('refuses the voicemail audio %j (outside the closed alphabet)', (voicemailAudio) => {
    expect(createCampaignSchema.safeParse({ ...valid, voicemailAudio }).success).toBe(false);
  });

  it('every voicemail prompt in the closed list is inside the FreeSWITCH audio alphabet', () => {
    for (const p of CAMPAIGN_VOICEMAIL_PROMPTS) expect(isSafeAudioTarget(p.value), p.value).toBe(true);
  });

  it('refuses an empty update and a status outside the closed list', () => {
    expect(updateCampaignSchema.safeParse({}).success).toBe(false);
    expect(updateCampaignSchema.safeParse({ status: 'COMPLETED' }).success).toBe(false);
    expect(updateCampaignSchema.safeParse({ status: 'RUNNING' }).success).toBe(true);
  });

  it('accepts only lower-case custom field keys in a mapping', () => {
    expect(mappingSchema.safeParse({ phone: 'Phone', custom: { team_size: 'Team' } }).success).toBe(true);
    expect(mappingSchema.safeParse({ phone: 'Phone', custom: { 'Team Size': 'Team' } }).success).toBe(false);
  });
});
