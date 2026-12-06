import {
  FlowNodeType,
  type CallFlowDocument,
  type TimeRouterNodeData,
} from '@azidtalk/shared-types';
import { z } from 'zod';
import { ESL_HANGUP_CAUSES } from '../telephony/esl/esl-commands.js';
import { checkWebhookUrlShape, webhookHttpAllowed, WEBHOOK_URL_MAX_LENGTH } from '../webhooks/webhook-url.js';

/**
 * Every audio target ends up in a FreeSWITCH application argument, where `${api(args)}` is EXPANDED (system runs a
 * shell command) and a space starts the next argument. So this is a closed alphabet: no dollar sign, braces, quotes,
 * backslash, space or newline. No files yet: uploaded prompts (Sprint 6) will live in a per-tenant directory.
 */
const AUDIO_SAFE_RE =
  /^(?:tone_stream:\/\/(?:%\([0-9,.]{1,60}\)|[vLl]=-?[0-9]{1,3};|;loops=[0-9]{1,2}|;){1,12}|local_stream:\/\/moh)$/;
/** IVR input: a fixed character class, never a free regex (same expansion hazard, plus ReDoS). */
const IVR_DIGITS_RE = /^[0-9*#]{1,8}$/;
const TIME_HHMM_RE = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const DATE_YYYYMMDD_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isSafeAudioTarget(value: string): boolean {
  return AUDIO_SAFE_RE.test(value);
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const audioSchema = z.string().min(1).max(240).refine(isSafeAudioTarget, { message: 'unsafe audio target' });

const entryNodeSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal(FlowNodeType.ENTRY),
  position: z.object({ x: z.number(), y: z.number() }),
  data: z.object({
    label: z.string().max(120).optional(),
    recordCalls: z.boolean().optional(),
  }),
});

const playbackNodeSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal(FlowNodeType.PLAYBACK),
  position: z.object({ x: z.number(), y: z.number() }),
  data: z.object({
    label: z.string().max(120).optional(),
    audioSource: audioSchema,
    repeat: z.number().int().min(1).max(5).optional(),
  }),
});

const ivrMenuNodeSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal(FlowNodeType.IVR_MENU),
  position: z.object({ x: z.number(), y: z.number() }),
  data: z.object({
    label: z.string().max(120).optional(),
    promptAudio: audioSchema,
    invalidAudio: audioSchema.optional(),
    minDigits: z.number().int().min(1).max(8).optional(),
    maxDigits: z.number().int().min(1).max(8).optional(),
    tries: z.number().int().min(1).max(5).optional(),
    timeoutMs: z.number().int().min(1000).max(30_000).optional(),
    terminators: z.string().regex(/^[#*]$/).optional(),
  }),
});

const timeRouterNodeSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal(FlowNodeType.TIME_ROUTER),
  position: z.object({ x: z.number(), y: z.number() }),
  data: z.object({
    label: z.string().max(120).optional(),
    timezone: z.string().min(1).max(80).refine(isValidTimezone, { message: 'invalid timezone' }),
    windows: z.array(
      z.object({
        days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
        start: z.string().regex(TIME_HHMM_RE),
        end: z.string().regex(TIME_HHMM_RE),
      }),
    ).max(50),
    holidays: z.array(z.string().regex(DATE_YYYYMMDD_RE)).max(100),
  }),
});

const ringGroupNodeSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal(FlowNodeType.RING_GROUP),
  position: z.object({ x: z.number(), y: z.number() }),
  data: z.object({
    label: z.string().max(120).optional(),
    ringGroupId: z.string().uuid(),
    timeoutSec: z.number().int().min(5).max(300).optional(),
  }),
});

const voicemailNodeSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal(FlowNodeType.VOICEMAIL),
  position: z.object({ x: z.number(), y: z.number() }),
  data: z.object({
    label: z.string().max(120).optional(),
    greetingAudio: audioSchema.optional(),
    recipientUserId: z.string().uuid().nullable().optional(),
    maxSeconds: z.number().int().min(5).max(300).optional(),
  }),
});

const hangupNodeSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal(FlowNodeType.HANGUP),
  position: z.object({ x: z.number(), y: z.number() }),
  data: z.object({
    label: z.string().max(120).optional(),
    cause: z.enum(ESL_HANGUP_CAUSES).optional(),
  }),
});

/**
 * Task 6.8. The URL is checked for shape here (https, no credentials, default port, no IP literal); the host allow-list
 * and the address policy are checked at call time, where the tenant and DNS are known (webhook-egress.ts).
 */
const webhookUrlSchema = z
  .string()
  .min(1)
  .max(WEBHOOK_URL_MAX_LENGTH)
  .refine((url) => checkWebhookUrlShape(url, webhookHttpAllowed()).ok, { message: 'webhook URL refused' });

const webhookNodeSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal(FlowNodeType.WEBHOOK),
  position: z.object({ x: z.number(), y: z.number() }),
  data: z.object({
    label: z.string().max(120).optional(),
    url: webhookUrlSchema,
    timeoutMs: z.number().int().min(500).max(3000).optional(),
  }),
});

export const callFlowNodeSchema = z.discriminatedUnion('type', [
  entryNodeSchema,
  playbackNodeSchema,
  ivrMenuNodeSchema,
  timeRouterNodeSchema,
  ringGroupNodeSchema,
  voicemailNodeSchema,
  webhookNodeSchema,
  hangupNodeSchema,
]);

export const callFlowDocumentSchema = z
  .object({
    entryNodeId: z.string().min(1).max(64),
    nodes: z.array(callFlowNodeSchema).min(1).max(100),
    edges: z
      .array(
        z.object({
          id: z.string().min(1).max(80),
          source: z.string().min(1).max(64),
          target: z.string().min(1).max(64),
          condition: z.string().regex(/^[a-z0-9_*#]{1,40}$/),
          label: z.string().max(80).optional(),
        }),
      )
      .max(200),
  })
  .superRefine((doc, ctx) => {
    const nodeIds = new Set<string>();
    for (const n of doc.nodes) {
      if (nodeIds.has(n.id)) {
        ctx.addIssue({ code: 'custom', path: ['nodes'], message: `duplicate node id ${n.id}` });
        return;
      }
      nodeIds.add(n.id);
    }
    const entry = doc.nodes.find((n) => n.id === doc.entryNodeId);
    if (!entry || entry.type !== FlowNodeType.ENTRY) {
      ctx.addIssue({ code: 'custom', path: ['entryNodeId'], message: 'entryNodeId must reference an ENTRY node' });
    }
    const branches = new Set<string>();
    for (const e of doc.edges) {
      const branch = `${e.source}:${e.condition}`;
      if (branches.has(branch)) ctx.addIssue({ code: 'custom', path: ['edges'], message: `duplicate branch ${branch}` });
      branches.add(branch);
      if (!nodeIds.has(e.source) || !nodeIds.has(e.target)) {
        ctx.addIssue({ code: 'custom', path: ['edges'], message: `edge ${e.id} references unknown node` });
      }
    }
  });

export function isIvrDigits(value: string): boolean {
  return IVR_DIGITS_RE.test(value);
}

export function parseCallFlowDocument(raw: unknown): CallFlowDocument | null {
  const res = callFlowDocumentSchema.safeParse(raw);
  return res.success ? (res.data) : null;
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/**
 * Business hours and holidays in the configured IANA timezone (task 5.5). A window whose end is not after its start
 * runs past midnight: it belongs to the day it STARTS on (Friday 22:00-02:00 covers Saturday 01:00). Equal = 24 h.
 */
export function evaluateTimeRouter(data: TimeRouterNodeData, now: Date = new Date()): 'open' | 'closed' | 'holiday' {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: data.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  if (data.holidays.includes(`${parts['year']}-${parts['month']}-${parts['day']}`)) return 'holiday';
  const day = WEEKDAY_MAP[parts['weekday'] ?? ''] ?? 0;
  const yesterday = (day + 6) % 7;
  const mins = Number(parts['hour'] ?? 0) * 60 + Number(parts['minute'] ?? 0);

  for (const w of data.windows) {
    const start = hhmmToMinutes(w.start);
    const end = hhmmToMinutes(w.end);
    if (end > start) {
      if (w.days.includes(day) && mins >= start && mins < end) return 'open';
    } else if ((w.days.includes(day) && mins >= start) || (w.days.includes(yesterday) && mins < end)) {
      return 'open';
    }
  }
  return 'closed';
}
