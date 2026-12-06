// Sprint 11 (tasks 11.1, 11.2): rules-only automations. Closed lists, a closed condition set, and deterministic matching.
import { describe, expect, it } from 'vitest';
import type { CallHungUp } from '../../src/common/contracts/index.js';
import type { TenantId } from '../../src/database/tenant-id.js';
import {
  automationRuleSchema,
  automationRuleUpdateSchema,
  factsFromHangup,
  factsFromVoicemail,
  ruleMatches,
} from '../../src/modules/webhooks/automation-rules.js';

const TENANT = '0b1f2c3d-0000-4000-8000-0000000000aa' as TenantId;
const CALL = '6f1e2d3c-0000-4000-8000-000000000001';

const hangupRule = (condition: object, action: object = { type: 'create_task', title: 'Call back' }) => ({
  name: 'Callback after a long answered call',
  trigger: 'call.hungup',
  condition,
  action,
});

describe('automationRuleSchema: closed triggers, conditions and actions', () => {
  it('accepts each trigger, condition and action of the closed lists', () => {
    expect(automationRuleSchema.safeParse(hangupRule({ type: 'disposition_equals', disposition: 'ANSWERED' })).success).toBe(true);
    expect(automationRuleSchema.safeParse(hangupRule({ type: 'duration_over', seconds: 120 }, { type: 'send_webhook', url: 'https://crm.example.test/h' })).success).toBe(true);
    expect(
      automationRuleSchema.safeParse({ name: 'VM', trigger: 'voicemail.received', condition: { type: 'duration_over', seconds: 5 }, action: { type: 'create_task', title: 'Listen' } }).success,
    ).toBe(true);
    expect(
      automationRuleSchema.safeParse({ name: 'Campaign', trigger: 'campaign.disposition', condition: { type: 'disposition_equals', disposition: 'NO_ANSWER' }, action: { type: 'create_task', title: 'Redial' } }).success,
    ).toBe(true);
  });

  it('defaults a new rule to enabled and trims its name', () => {
    const res = automationRuleSchema.parse({ ...hangupRule({ type: 'duration_over', seconds: 0 }), name: '  Spaced  ' });
    expect(res).toMatchObject({ enabled: true, name: 'Spaced' });
  });

  it.each([
    ['an unknown trigger', { ...hangupRule({ type: 'duration_over', seconds: 1 }), trigger: 'call.completed' }],
    ['an unknown disposition', hangupRule({ type: 'disposition_equals', disposition: 'SALE' })],
    ['a regex or free condition', hangupRule({ type: 'caller_matches', pattern: '.*' })],
    ['a negative duration', hangupRule({ type: 'duration_over', seconds: -1 })],
    ['a duration above one day', hangupRule({ type: 'duration_over', seconds: 86401 })],
    ['a fractional duration', hangupRule({ type: 'duration_over', seconds: 1.5 })],
    ['a string duration', hangupRule({ type: 'duration_over', seconds: '30' })],
    ['an unknown action', hangupRule({ type: 'duration_over', seconds: 1 }, { type: 'send_email', to: 'a@b.test' })],
    ['an empty task title', hangupRule({ type: 'duration_over', seconds: 1 }, { type: 'create_task', title: '   ' })],
    ['a task title over 120 characters', hangupRule({ type: 'duration_over', seconds: 1 }, { type: 'create_task', title: 'x'.repeat(121) })],
    ['an extra field (strict)', { ...hangupRule({ type: 'duration_over', seconds: 1 }), tenantId: 'other' }],
    ['a disposition condition on a voicemail, which has no disposition', { name: 'VM', trigger: 'voicemail.received', condition: { type: 'disposition_equals', disposition: 'ANSWERED' }, action: { type: 'create_task', title: 'x' } }],
  ])('refuses %s', (_label, input) => {
    expect(automationRuleSchema.safeParse(input).success).toBe(false);
  });

  it('an update changes some fields and must not be empty', () => {
    expect(automationRuleUpdateSchema.safeParse({ enabled: false }).success).toBe(true);
    expect(automationRuleUpdateSchema.safeParse({}).success).toBe(false);
    expect(automationRuleUpdateSchema.safeParse({ trigger: 'nope' }).success).toBe(false);
  });
});

describe('ruleMatches: deterministic, and only the rule trigger', () => {
  const answered = { trigger: 'call.hungup', eventKey: 'call.hungup:x', callUuid: CALL, disposition: 'ANSWERED', durationSec: 42, occurredAt: '2026-12-03T10:00:00.000Z', voicemailId: null } as const;

  it('matches a disposition equal to the rule', () => {
    expect(ruleMatches({ trigger: 'call.hungup', condition: { type: 'disposition_equals', disposition: 'ANSWERED' } }, answered)).toBe(true);
    expect(ruleMatches({ trigger: 'call.hungup', condition: { type: 'disposition_equals', disposition: 'NO_ANSWER' } }, answered)).toBe(false);
  });

  it('never matches a disposition condition on an event that has none', () => {
    const vm = { ...answered, trigger: 'voicemail.received', disposition: null } as const;
    expect(ruleMatches({ trigger: 'voicemail.received', condition: { type: 'disposition_equals', disposition: 'ANSWERED' } }, vm)).toBe(false);
  });

  it('duration_over is strictly greater than N seconds', () => {
    const at = (seconds: number) => ({ type: 'duration_over' as const, seconds });
    expect(ruleMatches({ trigger: 'call.hungup', condition: at(30) }, { ...answered, durationSec: 31 })).toBe(true);
    expect(ruleMatches({ trigger: 'call.hungup', condition: at(30) }, { ...answered, durationSec: 30 })).toBe(false);
    expect(ruleMatches({ trigger: 'call.hungup', condition: at(0) }, { ...answered, durationSec: 0 })).toBe(false);
    expect(ruleMatches({ trigger: 'call.hungup', condition: at(0) }, { ...answered, durationSec: 1 })).toBe(true);
  });

  it('a rule for another trigger never matches', () => {
    expect(ruleMatches({ trigger: 'voicemail.received', condition: { type: 'duration_over', seconds: 0 } }, answered)).toBe(false);
  });
});

describe('factsFromHangup: keyed on the channel UUID, one event per call', () => {
  const hangup = (over: Partial<CallHungUp> = {}): CallHungUp =>
    ({
      type: 'call.hungup',
      tenantId: TENANT,
      callId: CALL,
      legId: CALL,
      leg: 'A',
      sipUser: null,
      caller: null,
      destination: null,
      node: 'fs:8021',
      at: new Date('2026-12-03T10:00:00Z'),
      cause: 'NORMAL_CLEARING',
      startedAt: new Date('2026-12-03T09:59:00Z'),
      answeredAt: new Date('2026-12-03T09:59:05Z'),
      endedAt: new Date('2026-12-03T10:00:00Z'),
      billsec: 55,
      ...over,
    });

  it('an answered A leg is ANSWERED with its billable seconds, keyed on the call UUID', () => {
    expect(factsFromHangup(hangup())).toEqual({
      trigger: 'call.hungup',
      eventKey: `call.hungup:${CALL}`,
      callUuid: CALL,
      disposition: 'ANSWERED',
      durationSec: 55,
      occurredAt: '2026-12-03T10:00:00.000Z',
      voicemailId: null,
    });
  });

  it('an unanswered call takes its disposition from the cause, as the CDR does', () => {
    expect(factsFromHangup(hangup({ answeredAt: null, cause: 'NO_ANSWER', billsec: 0 }))?.disposition).toBe('NO_ANSWER');
    expect(factsFromHangup(hangup({ answeredAt: null, cause: 'USER_BUSY', billsec: 0 }))?.disposition).toBe('BUSY');
  });

  it('a B leg is not the call: it produces no facts, so a call is counted once', () => {
    expect(factsFromHangup(hangup({ leg: 'B', legId: 'b-leg-uuid' }))).toBeNull();
  });
});

describe('factsFromVoicemail: keyed on the voicemail id', () => {
  it('uses the voicemail id as the event key and carries no disposition', () => {
    const facts = factsFromVoicemail({
      tenantId: TENANT,
      voicemail: {
        id: '7a7a7a7a-0000-4000-8000-000000000009',
        callUuid: CALL,
        didNumber: '9001',
        callerNumber: '15550100',
        recipientUserId: null,
        durationSec: 9,
        listened: false,
        createdAt: '2026-12-03T10:05:00.000Z',
      },
    });
    expect(facts).toEqual({
      trigger: 'voicemail.received',
      eventKey: 'voicemail.received:7a7a7a7a-0000-4000-8000-000000000009',
      callUuid: CALL,
      disposition: null,
      durationSec: 9,
      occurredAt: '2026-12-03T10:05:00.000Z',
      voicemailId: '7a7a7a7a-0000-4000-8000-000000000009',
    });
  });
});
