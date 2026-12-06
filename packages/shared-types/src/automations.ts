/**
 * Workflow automations (Sprint 11, tasks 11.1-11.3). Rules only: a trigger, one condition and one action, all from closed
 * lists. There is no free expression, no scripting and no model in the loop; the same event always gives the same result.
 * Types and constants only, safe to import from the browser.
 */
import type { CdrDispositionType } from './calls.js';

export const AUTOMATION_TRIGGERS = ['call.hungup', 'voicemail.received', 'campaign.disposition'] as const;
export type AutomationTrigger = (typeof AUTOMATION_TRIGGERS)[number];

/** Dispositions a rule can match: the same five the CDR records. */
export const AUTOMATION_DISPOSITIONS: readonly CdrDispositionType[] = ['ANSWERED', 'BUSY', 'NO_ANSWER', 'CANCELED', 'FAILED'];

export type AutomationCondition =
  | { readonly type: 'disposition_equals'; readonly disposition: CdrDispositionType }
  /** Strictly longer than `seconds` (0..86400). */
  | { readonly type: 'duration_over'; readonly seconds: number };

export type AutomationAction =
  /** A signed-less JSON POST of the event through the SSRF-safe client; `url` must be https and allow-listed. */
  | { readonly type: 'send_webhook'; readonly url: string }
  /** One row in `automation_tasks` for the call (or voicemail) that fired the rule. */
  | { readonly type: 'create_task'; readonly title: string };

export interface AutomationRuleRecord {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly trigger: AutomationTrigger;
  readonly condition: AutomationCondition;
  readonly action: AutomationAction;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateAutomationRuleRequest {
  readonly name: string;
  readonly enabled?: boolean;
  readonly trigger: AutomationTrigger;
  readonly condition: AutomationCondition;
  readonly action: AutomationAction;
}

export interface UpdateAutomationRuleRequest {
  readonly name?: string;
  readonly enabled?: boolean;
  readonly trigger?: AutomationTrigger;
  readonly condition?: AutomationCondition;
  readonly action?: AutomationAction;
}

/** The tenant's webhook host allow-list (task 6.8 D5). Empty means every webhook is refused. */
export interface WebhookHostsRecord {
  readonly hosts: readonly string[];
}

export interface UpdateWebhookHostsRequest {
  readonly hosts: readonly string[];
}

export interface AutomationTaskRecord {
  readonly id: string;
  readonly ruleId: string;
  readonly callUuid: string | null;
  readonly title: string;
  readonly createdAt: string;
}
