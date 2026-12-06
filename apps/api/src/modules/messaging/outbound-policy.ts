import { MESSAGE_BODY_MAX_CHARS, type MessagingChannel, WHATSAPP_SERVICE_WINDOW_HOURS, WHATSAPP_TEMPLATES } from '@azidtalk/shared-types';

/** WhatsApp customer-service window (Meta rule): free-form messages only within 24 h of the customer's last message. */
export const SERVICE_WINDOW_MS = WHATSAPP_SERVICE_WINDOW_HOURS * 60 * 60 * 1000;

const MAX_TEMPLATE_PARAMS = 10;
const MAX_TEMPLATE_PARAM_CHARS = 200;

export type PolicyCode =
  'outside_service_window' | 'template_not_allowed' | 'unknown_template' | 'template_params' | 'body_empty' | 'body_too_long';

const HTTP_STATUS: Readonly<Record<PolicyCode, 400 | 409>> = {
  outside_service_window: 409,
  template_not_allowed: 400,
  unknown_template: 400,
  template_params: 400,
  body_empty: 400,
  body_too_long: 400,
};

/** A refused send. `code` is a fixed snake_case word (safe to return); it never carries the body. */
export class MessagingPolicyError extends Error {
  constructor(
    readonly code: PolicyCode,
    readonly httpStatus: 400 | 409,
  ) {
    super(code);
    this.name = 'MessagingPolicyError';
  }
}

/** Length in Unicode code points, the unit the body limit and the database CHECK both use. */
export function codePointLength(value: string): number {
  return [...value].length;
}

/** True when `lastInboundAt` is less than 24 hours before `now`. Never true without an inbound message. */
export function isWithinServiceWindow(lastInboundAt: Date | null, now: Date): boolean {
  if (lastInboundAt === null) return false;
  return now.getTime() - lastInboundAt.getTime() < SERVICE_WINDOW_MS;
}

/** SMS has no window. WhatsApp needs the window open. */
export function canSendFreeText(channel: MessagingChannel, lastInboundAt: Date | null, now: Date): boolean {
  return channel === 'SMS' || isWithinServiceWindow(lastInboundAt, now);
}

export type SendInput = { readonly text: string } | { readonly templateId: string; readonly variables?: readonly string[] };

export type OutboundPlan =
  | { readonly kind: 'text'; readonly body: string }
  | {
      readonly kind: 'template';
      readonly templateId: string;
      readonly language: string;
      readonly params: readonly string[];
      readonly body: string;
    };

function refuse(code: PolicyCode): never {
  throw new MessagingPolicyError(code, HTTP_STATUS[code]);
}

/** A template variable: not blank, at most 200 characters, no line break or tab, no run of 4+ spaces (WhatsApp rules). */
function isValidTemplateParam(value: string): boolean {
  return value.trim() !== '' && codePointLength(value) <= MAX_TEMPLATE_PARAM_CHARS && !/[\r\n\t]/.test(value) && !/ {4,}/.test(value);
}

/** Fills `{{1}}`..`{{n}}`. Each placeholder is replaced once, so a variable that looks like a placeholder stays literal. */
export function renderTemplate(text: string, params: readonly string[]): string {
  return text.replace(/\{\{(\d+)\}\}/g, (_match, index: string) => params[Number(index) - 1] ?? '');
}

/**
 * Decides whether an outbound message may be sent, and what goes to the provider. Pure: the caller supplies `now`.
 * - Free text: 1..1600 characters. WhatsApp needs the 24-hour window open; SMS does not.
 * - Template: WhatsApp only, and the id must be on the closed list. Variables must match the template's count.
 */
export function planOutbound(
  context: { readonly channel: MessagingChannel; readonly lastInboundAt: Date | null; readonly now: Date },
  input: SendInput,
): OutboundPlan {
  if ('text' in input) {
    if (input.text.trim() === '') refuse('body_empty');
    if (codePointLength(input.text) > MESSAGE_BODY_MAX_CHARS) refuse('body_too_long');
    if (context.channel === 'WHATSAPP' && !isWithinServiceWindow(context.lastInboundAt, context.now)) {
      refuse('outside_service_window');
    }
    return { kind: 'text', body: input.text };
  }

  if (context.channel !== 'WHATSAPP') refuse('template_not_allowed');
  const template = WHATSAPP_TEMPLATES.find((t) => t.id === input.templateId);
  if (!template) refuse('unknown_template');
  const params = [...(input.variables ?? [])];
  if (params.length !== template.paramCount || params.length > MAX_TEMPLATE_PARAMS) refuse('template_params');
  if (!params.every(isValidTemplateParam)) refuse('template_params');
  const body = renderTemplate(template.text, params);
  if (codePointLength(body) > MESSAGE_BODY_MAX_CHARS) refuse('body_too_long');
  return { kind: 'template', templateId: template.id, language: template.language, params, body };
}
