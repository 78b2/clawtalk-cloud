import { z } from 'zod';
import { SIP_USER_RE, type CallEvent } from '../../../common/contracts/index.js';
import type { TenantId } from '../../../database/tenant-id.js';
import type { CdrDisposition } from '../../../generated/prisma/client.js';

const SLUG_RE = /^[a-z0-9]{3,20}$/;
const uuidSchema = z.string().uuid();
/** Width of the `cdrs` text columns (caller_number, destination_number, hangup_cause). */
const TEXT_MAX = 64;

/** The channel events of the §6 subscription (BACKGROUND_JOB and HEARTBEAT are not domain events). */
const TYPE_BY_EVENT: Readonly<Record<string, CallEvent['type']>> = {
  CHANNEL_CREATE: 'call.started',
  CHANNEL_ANSWER: 'call.answered',
  CHANNEL_BRIDGE: 'call.bridged',
  CHANNEL_HANGUP_COMPLETE: 'call.hungup',
};

/** Deterministic CDR disposition mapping (spec 21 §6, D22). */
export function mapDisposition(answeredAt: Date | null, hangupCause: string): CdrDisposition {
  if (answeredAt !== null) return 'ANSWERED';
  switch (hangupCause) {
    case 'USER_BUSY':
      return 'BUSY';
    case 'NO_ANSWER':
    case 'NO_USER_RESPONSE':
    case 'ALLOTTED_TIMEOUT':
      return 'NO_ANSWER';
    case 'ORIGINATOR_CANCEL':
      return 'CANCELED';
    default:
      return 'FAILED';
  }
}

/** FreeSWITCH µs timestamp; `"0"`, missing or garbage -> null. */
function parseMicros(raw: string | undefined): Date | null {
  if (!raw || raw === '0' || !/^[0-9]{1,19}$/.test(raw)) return null;
  const us = Number(raw);
  if (!Number.isFinite(us) || us <= 0) return null;
  return new Date(Math.floor(us / 1000));
}

function readHeader(headers: Record<string, unknown>, key: string): string | undefined {
  const v = headers[key];
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  return undefined;
}

function readText(headers: Record<string, unknown>, key: string): string | null {
  const v = readHeader(headers, key);
  return v === undefined || v === '' ? null : v.slice(0, TEXT_MAX);
}

export interface MappedEvent {
  readonly event: CallEvent;
  /** `Caller-Channel-Created-Time`, present on every channel event: when this leg really started. */
  readonly channelCreatedAt: Date | null;
}

/**
 * Raw ESL event JSON -> tenant-bound `CallEvent` (spec 21 D20). Pure apart from the injected slug resolver.
 * - The tenant comes ONLY from `variable_azid_tenant_slug` (never from any SIP header variable). Missing -> dropped and
 *   counted (`droppedMissingSlug`); bad syntax or unknown -> `droppedUnknownSlug`.
 * - `Unique-ID` and `variable_azid_call_id` must be UUIDs, else `droppedInvalidPayload`.
 * - `sipUser` only if it is `<slug>-<ext>` of the same tenant.
 *
 * Note: an inbound A-leg's CHANNEL_CREATE always fires before the dialplan exports the slug, so it is dropped here
 * (counted as missing). The bridge emits that leg's `call.started` from its first slug-bearing event instead.
 */
export class EslEventMapper {
  readonly stats = {
    droppedMissingSlug: 0,
    droppedUnknownSlug: 0,
    droppedInvalidPayload: 0,
  };

  constructor(private readonly resolveTenantId: (slug: string) => Promise<TenantId | null> | TenantId | null) {}

  async map(headers: Record<string, unknown>, node: string): Promise<CallEvent | null> {
    return (await this.mapDetailed(headers, node))?.event ?? null;
  }

  async mapDetailed(headers: Record<string, unknown>, node: string): Promise<MappedEvent | null> {
    const type = TYPE_BY_EVENT[readHeader(headers, 'Event-Name') ?? ''];
    if (!type) return null;

    const slug = readHeader(headers, 'variable_azid_tenant_slug');
    if (!slug) {
      this.stats.droppedMissingSlug++;
      return null;
    }
    if (!SLUG_RE.test(slug)) {
      this.stats.droppedUnknownSlug++;
      return null;
    }

    const legParsed = uuidSchema.safeParse(readHeader(headers, 'Unique-ID'));
    const callParsed = uuidSchema.safeParse(readHeader(headers, 'variable_azid_call_id'));
    if (!legParsed.success || !callParsed.success) {
      this.stats.droppedInvalidPayload++;
      return null;
    }

    const tenantId = await this.resolveTenantId(slug);
    if (tenantId === null) {
      this.stats.droppedUnknownSlug++;
      return null;
    }

    const legId = legParsed.data.toLowerCase();
    const callId = callParsed.data.toLowerCase();
    const rawSipUser = readHeader(headers, 'variable_azid_sip_user');
    const sipUser =
      rawSipUser !== undefined && SIP_USER_RE.test(rawSipUser) && rawSipUser.startsWith(`${slug}-`) ? rawSipUser : null;
    const at = parseMicros(readHeader(headers, 'Event-Date-Timestamp')) ?? new Date();
    const channelCreatedAt = parseMicros(readHeader(headers, 'Caller-Channel-Created-Time'));

    const base = {
      tenantId,
      callId,
      legId,
      leg: callId === legId ? ('A' as const) : ('B' as const),
      sipUser,
      caller: readText(headers, 'Caller-Caller-ID-Number'),
      destination: readText(headers, 'Caller-Destination-Number'),
      node,
      at,
    };

    if (type !== 'call.hungup') return { event: { ...base, type }, channelCreatedAt };

    const startedAt = channelCreatedAt ?? at;
    const rawEnded = parseMicros(readHeader(headers, 'Caller-Channel-Hangup-Time')) ?? at;
    const endedAt = rawEnded.getTime() < startedAt.getTime() ? startedAt : rawEnded;
    const rawAnswered = parseMicros(readHeader(headers, 'Caller-Channel-Answered-Time'));
    const answeredAt = rawAnswered !== null && rawAnswered.getTime() >= startedAt.getTime() ? rawAnswered : null;
    const billsecRaw = readHeader(headers, 'variable_billsec') ?? '0';
    const billsec = /^[0-9]{1,9}$/.test(billsecRaw) ? Number(billsecRaw) : 0;

    return {
      event: {
        ...base,
        type,
        cause: (readText(headers, 'Hangup-Cause') ?? 'UNKNOWN').slice(0, TEXT_MAX),
        startedAt,
        answeredAt,
        endedAt,
        billsec,
      },
      channelCreatedAt,
    };
  }
}
