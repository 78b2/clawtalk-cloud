/**
 * Rules-only automations (Sprint 11, tasks 11.1-11.2). Pure: the input schema, the event facts, and the match. No I/O, so
 * the same event always gives the same answer. There is no expression language: a condition is one of two closed shapes.
 */
import { AUTOMATION_TRIGGERS, type AutomationCondition, type AutomationTrigger, type CdrDispositionType } from '@azidtalk/shared-types';
import { z } from 'zod';
import type { CallHungUp, VoicemailCreatedEvent } from '../../common/contracts/index.js';
import { mapDisposition } from '../telephony/esl/esl-mapper.js';

const DISPOSITIONS = ['ANSWERED', 'BUSY', 'NO_ANSWER', 'CANCELED', 'FAILED'] as const;
const MAX_DURATION_SECONDS = 86_400;

const dispositionSchema = z.enum(DISPOSITIONS);
const conditionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('disposition_equals'), disposition: dispositionSchema }),
  z.strictObject({ type: z.literal('duration_over'), seconds: z.number().int().min(0).max(MAX_DURATION_SECONDS) }),
]);
const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('send_webhook'), url: z.string().min(1).max(2048) }),
  z.strictObject({ type: z.literal('create_task'), title: z.string().trim().min(1).max(120) }),
]);

/** A complete rule. A disposition cannot be matched on a voicemail, which has none. */
export const automationRuleSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(120),
    enabled: z.boolean().default(true),
    trigger: z.enum(AUTOMATION_TRIGGERS),
    condition: conditionSchema,
    action: actionSchema,
  })
  .superRefine((rule, ctx) => {
    if (rule.trigger === 'voicemail.received' && rule.condition.type === 'disposition_equals') {
      ctx.addIssue({ code: 'custom', path: ['condition'], message: 'a voicemail has no disposition' });
    }
  });

/** A partial update. Re-validated as a whole rule after it is merged with the stored one. */
export const automationRuleUpdateSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(120).optional(),
    enabled: z.boolean().optional(),
    trigger: z.enum(AUTOMATION_TRIGGERS).optional(),
    condition: conditionSchema.optional(),
    action: actionSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'nothing to change' });

export type AutomationRuleInput = z.infer<typeof automationRuleSchema>;

/** What a rule needs to be matched: nothing about its name or its storage. */
export interface RuleView {
  readonly trigger: AutomationTrigger;
  readonly condition: AutomationCondition;
}

/** The facts of one event, keyed for idempotency. `eventKey` is the channel UUID (a call) or the voicemail id. */
export interface AutomationEventFacts {
  readonly trigger: AutomationTrigger;
  readonly eventKey: string;
  readonly callUuid: string | null;
  readonly disposition: CdrDispositionType | null;
  readonly durationSec: number;
  readonly occurredAt: string;
  readonly voicemailId: string | null;
}

/** Deterministic: the trigger must be the event's, and the condition must hold. Duration is strictly over N seconds. */
export function ruleMatches(rule: RuleView, facts: AutomationEventFacts): boolean {
  if (rule.trigger !== facts.trigger) return false;
  if (rule.condition.type === 'disposition_equals') {
    return facts.disposition !== null && facts.disposition === rule.condition.disposition;
  }
  return facts.durationSec > rule.condition.seconds;
}

/**
 * A call ends once per A leg. Only the A leg is the call, and its channel UUID is the key, so a replayed hangup (an
 * ESL reconnect) is the same event and a B leg is not counted at all.
 */
export function factsFromHangup(ev: CallHungUp): AutomationEventFacts | null {
  if (ev.leg !== 'A') return null;
  return {
    trigger: 'call.hungup',
    eventKey: `call.hungup:${ev.callId}`,
    callUuid: ev.callId,
    disposition: mapDisposition(ev.answeredAt, ev.cause),
    durationSec: ev.billsec,
    occurredAt: ev.endedAt.toISOString(),
    voicemailId: null,
  };
}

export function factsFromVoicemail(ev: VoicemailCreatedEvent): AutomationEventFacts {
  const vm = ev.voicemail;
  return {
    trigger: 'voicemail.received',
    eventKey: `voicemail.received:${vm.id}`,
    callUuid: vm.callUuid,
    disposition: null,
    durationSec: vm.durationSec,
    occurredAt: vm.createdAt,
    voicemailId: vm.id,
  };
}
