import {
  DISPOSITION_CODES,
  type CampaignAgentAnalytics,
  type CampaignAnalytics,
  type DispositionCode,
  type DispositionCounts,
} from '@azidtalk/shared-types';

export { DISPOSITION_CODES, type DispositionCode };

/**
 * Sprint 8 (8.6-8.8): deterministic disposition rules. Pure: no I/O, so every rule is tested without Redis or PostgreSQL.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** A callback may be booked at most this many calendar days ahead, counted in the tenant time zone (task 8.7). */
export const CALLBACK_MAX_CALENDAR_DAYS = 30;

export function isDispositionCode(value: unknown): value is DispositionCode {
  return typeof value === 'string' && (DISPOSITION_CODES as readonly string[]).includes(value);
}

/** The lead was reached: any code except NO_ANSWER (busy, no answer, or the voicemail was the only outcome). */
export function isConnectedDisposition(code: DispositionCode): boolean {
  return code !== 'NO_ANSWER';
}

export interface PendingDisposition {
  readonly callUuid: string;
  readonly campaignId: string;
  readonly contactId: string;
}

/** The dialer's view of one agent. `pendingDisposition` is null only when the agent has no unfinished call. */
export interface AgentDialingState {
  readonly pendingDisposition: PendingDisposition | null;
}

/**
 * Task 8.6: the next campaign call may be dialed only when the previous one has a disposition. Fails closed: any
 * state that is not an explicit `pendingDisposition: null` (missing, undefined, malformed) refuses the dial.
 */
export function canDialNext(state: AgentDialingState): boolean {
  return state?.pendingDisposition === null;
}

// --- Callback time (task 8.7) -------------------------------------------------------------------------------------

export interface LocalDateTime {
  readonly y: number;
  readonly mo: number;
  readonly d: number;
  readonly h: number;
  readonly mi: number;
  readonly s: number;
}

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** Strict `YYYY-MM-DDTHH:mm[:ss]`: no offset, no space, no impossible dates (2026-02-30) or times (24:00). */
export function parseLocalDateTime(text: string): LocalDateTime | null {
  const m = LOCAL_RE.exec(text);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = m[6] === undefined ? 0 : Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return { y, mo, d, h, mi, s };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    // Throws RangeError for an unknown IANA zone: a bad tenant zone is an error, never a silent UTC.
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** The zone's wall clock at `utcMs`, read as if it were UTC, minus `utcMs`: the UTC offset in ms. */
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = formatterFor(timeZone).formatToParts(new Date(utcMs));
  const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const wallAsUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return wallAsUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * Converts a wall-clock time in `timeZone` to a UTC instant (ms). Returns null when that wall-clock time does not
 * exist (the spring-forward gap). An ambiguous time (the autumn overlap) resolves to one of its two instants.
 */
export function zonedLocalToUtcMs(local: LocalDateTime, timeZone: string): number | null {
  const naive = Date.UTC(local.y, local.mo - 1, local.d, local.h, local.mi, local.s);
  const guess1 = naive - zoneOffsetMs(naive, timeZone);
  const guess2 = naive - zoneOffsetMs(guess1, timeZone);
  // A valid instant reads back as the same wall-clock time; a gap has no such instant.
  return zoneOffsetMs(guess2, timeZone) === naive - guess2 ? guess2 : null;
}

/** The calendar date (y, mo, d) of `utcMs` in `timeZone`, as a day number for exact day arithmetic. */
function calendarDayIn(utcMs: number, timeZone: string): number {
  const wall = new Date(utcMs + zoneOffsetMs(utcMs, timeZone));
  return Math.floor(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate()) / DAY_MS);
}

export type CallbackRejection = 'format' | 'nonexistent_local_time' | 'past' | 'too_far';

export type CallbackCheck = { readonly ok: true; readonly atMs: number } | { readonly ok: false; readonly reason: CallbackRejection };

/**
 * Task 8.7. The agent's local wall-clock time must parse, exist in the tenant zone, be strictly after `nowMs`, and fall
 * on a calendar day at most 30 days after today's calendar day in that zone.
 */
export function validateCallbackTime(text: string, timeZone: string, nowMs: number): CallbackCheck {
  const local = parseLocalDateTime(text);
  if (!local) return { ok: false, reason: 'format' };
  const atMs = zonedLocalToUtcMs(local, timeZone);
  if (atMs === null) return { ok: false, reason: 'nonexistent_local_time' };
  if (atMs <= nowMs) return { ok: false, reason: 'past' };
  const callbackDay = Math.floor(Date.UTC(local.y, local.mo - 1, local.d) / DAY_MS);
  if (callbackDay - calendarDayIn(nowMs, timeZone) > CALLBACK_MAX_CALENDAR_DAYS) return { ok: false, reason: 'too_far' };
  return { ok: true, atMs };
}

// --- Redis queue contract (owned by the dialer, src/modules/dialer/dialer-queue.ts) ----------------------------

/**
 * The campaign queue a callback re-enters. The key and the score (ms, next-eligible time) are the dialer's; this
 * module does not build them. `callbackScore` is kept only to state the unit in one place.
 */
export function callbackQueueKey(tenantId: string, campaignId: string): string {
  return `dialer:${tenantId}:${campaignId}`;
}

/** The dialer's score is milliseconds. */
export function callbackScore(atMs: number): number {
  return atMs;
}

// --- Campaign analytics (task 8.8) --------------------------------------------------------------------------------

export interface CampaignTotals {
  readonly calls: number;
  readonly connectedCalls: number;
  readonly contactsAttempted: number;
  readonly contactsReached: number;
}

/** One group of the SQL aggregate: an agent, one disposition code and how many calls had it. */
export interface AgentDispositionRow {
  readonly agentUserId: string | null;
  readonly agentName: string | null;
  readonly disposition: DispositionCode;
  readonly n: number;
}

export function emptyCounts(): DispositionCounts {
  return Object.fromEntries(DISPOSITION_CODES.map((code) => [code, 0])) as DispositionCounts;
}

/** A percentage to one decimal place, or null when there is no base (never 0 or NaN for an empty campaign). */
function pct(part: number, whole: number): number | null {
  return whole === 0 ? null : Math.round((part / whole) * 1000) / 10;
}

/** Builds the campaign numbers from the SQL totals and the per-agent groups. Agents: most calls first, unknown last. */
export function buildCampaignAnalytics(input: {
  readonly campaignId: string;
  readonly totals: CampaignTotals;
  readonly agentRows: readonly AgentDispositionRow[];
}): CampaignAnalytics {
  const dispositions = emptyCounts();
  const agents = new Map<string, CampaignAgentAnalytics>();
  for (const row of input.agentRows) {
    dispositions[row.disposition] += row.n;
    const key = row.agentUserId ?? '';
    let agent = agents.get(key);
    if (!agent) {
      agent = { agentUserId: row.agentUserId, agentName: row.agentName, calls: 0, dispositions: emptyCounts() };
      agents.set(key, agent);
    }
    agent.calls += row.n;
    agent.dispositions[row.disposition] += row.n;
  }
  const sorted = [...agents.values()].sort((a, b) => {
    if (a.agentUserId === null || b.agentUserId === null) return Number(a.agentUserId === null) - Number(b.agentUserId === null);
    return b.calls - a.calls || (a.agentUserId < b.agentUserId ? -1 : a.agentUserId > b.agentUserId ? 1 : 0);
  });
  const t = input.totals;
  return {
    campaignId: input.campaignId,
    contactsAttempted: t.contactsAttempted,
    contactsReached: t.contactsReached,
    contactRatePct: pct(t.contactsReached, t.contactsAttempted),
    callsPlaced: t.calls,
    callsConnected: t.connectedCalls,
    connectionRatePct: pct(t.connectedCalls, t.calls),
    dispositions,
    agents: sorted,
  };
}
