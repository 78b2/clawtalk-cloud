// The new-rule form, checked before anything is sent. The API applies the same rules; this gives the Admin the reason
// on the field, in plain language, and never sends a rule that the server would refuse for a form-level reason.
import type { AutomationAction, AutomationCondition, AutomationTrigger, CdrDispositionType, CreateAutomationRuleRequest } from '@azidtalk/shared-types';

export type RuleConditionType = 'disposition_equals' | 'duration_over';
export type RuleActionType = 'create_task' | 'send_webhook';

export interface RuleDraft {
  readonly name: string;
  readonly trigger: AutomationTrigger;
  readonly conditionType: RuleConditionType;
  readonly disposition: CdrDispositionType;
  /** Kept as text, the way the input holds it, so an empty or half-typed value can be reported. */
  readonly seconds: string;
  readonly actionType: RuleActionType;
  readonly title: string;
  readonly url: string;
}

export type RuleDraftField = 'name' | 'seconds' | 'title' | 'url';

export const EMPTY_RULE_DRAFT: RuleDraft = {
  name: '',
  trigger: 'call.hungup',
  conditionType: 'duration_over',
  disposition: 'ANSWERED',
  seconds: '',
  actionType: 'create_task',
  title: '',
  url: 'https://',
};

export const RULE_MESSAGES = {
  name: 'Enter a name for the rule.',
  nameLong: 'The name must be 120 characters or fewer.',
  seconds: 'Enter whole seconds from 0 to 86400.',
  title: 'Enter a title for the task.',
  titleLong: 'The title must be 120 characters or fewer.',
  url: 'Use an https:// address, such as https://crm.example.com/hook.',
} as const;

const MAX_NAME = 120;
const MAX_TITLE = 120;
const MAX_URL = 2048;
const MAX_SECONDS = 86_400;

export type RuleDraftResult = { readonly ok: true; readonly request: CreateAutomationRuleRequest } | { readonly ok: false; readonly errors: Partial<Record<RuleDraftField, string>> };

/** A voicemail has no disposition, so a voicemail rule always uses the duration condition. */
const effectiveConditionType = (d: RuleDraft): RuleConditionType => (d.trigger === 'voicemail.received' ? 'duration_over' : d.conditionType);

function parseSeconds(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n <= MAX_SECONDS ? n : null;
}

/** https only, a host, no spaces, and short enough for the API. Returns the trimmed address or null. */
function parseHttpsUrl(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL || /\s/.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' && u.hostname.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function validateRuleDraft(d: RuleDraft): RuleDraftResult {
  const errors: Partial<Record<RuleDraftField, string>> = {};

  const name = d.name.trim();
  if (name.length === 0) errors.name = RULE_MESSAGES.name;
  else if (name.length > MAX_NAME) errors.name = RULE_MESSAGES.nameLong;

  const conditionType = effectiveConditionType(d);
  let condition: AutomationCondition | null = null;
  if (conditionType === 'disposition_equals') {
    condition = { type: 'disposition_equals', disposition: d.disposition };
  } else {
    const seconds = parseSeconds(d.seconds);
    if (seconds === null) errors.seconds = RULE_MESSAGES.seconds;
    else condition = { type: 'duration_over', seconds };
  }

  let action: AutomationAction | null = null;
  if (d.actionType === 'create_task') {
    const title = d.title.trim();
    if (title.length === 0) errors.title = RULE_MESSAGES.title;
    else if (title.length > MAX_TITLE) errors.title = RULE_MESSAGES.titleLong;
    else action = { type: 'create_task', title };
  } else {
    const url = parseHttpsUrl(d.url);
    if (url === null) errors.url = RULE_MESSAGES.url;
    else action = { type: 'send_webhook', url };
  }

  if (Object.keys(errors).length > 0 || condition === null || action === null) {
    return { ok: false, errors };
  }
  return { ok: true, request: { name, trigger: d.trigger, condition, action } };
}
