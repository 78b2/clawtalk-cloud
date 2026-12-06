import { z } from 'zod';
import type { OutboxEntry } from './outbox-store.js';

/** Rows the relay claims per transaction. Small enough that one ClickHouse insert and one commit stay quick. */
export const OUTBOX_BATCH_SIZE = 100;

const RETRY_BASE_MS = 1_000;
const RETRY_CAP_MS = 60_000;

/**
 * Backoff for a tenant whose delivery failed: 1 s, 2 s, 4 s and so on, capped at 60 s (spec 26, 7.8). Retries are never
 * abandoned: a CDR is delivered when ClickHouse recovers, so nothing is dropped.
 */
export function retryDelayMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 16);
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** exponent);
}

export const CDR_DISPOSITIONS = ['ANSWERED', 'BUSY', 'NO_ANSWER', 'CANCELED', 'FAILED'] as const;

/**
 * What the outbox stores for one CDR. Plain JSON, with times as ISO strings. `v` is the payload version: a reader
 * that sees another version refuses the row instead of guessing.
 */
export const cdrOutboxPayloadSchema = z.object({
  v: z.literal(1),
  cdrId: z.uuid(),
  callId: z.uuid(),
  legUuid: z.uuid(),
  leg: z.enum(['A', 'B']),
  fsNode: z.string().max(64),
  sipUser: z.string().max(64).nullable(),
  userId: z.uuid().nullable(),
  callerNumber: z.string().max(64).nullable(),
  destinationNumber: z.string().max(64).nullable(),
  startedAt: z.iso.datetime(),
  answeredAt: z.iso.datetime().nullable(),
  endedAt: z.iso.datetime(),
  billsec: z.number().int().min(0),
  hangupCause: z.string().max(64),
  disposition: z.enum(CDR_DISPOSITIONS),
});

export type CdrOutboxPayload = z.infer<typeof cdrOutboxPayloadSchema>;

/** The CDR fields the outbox needs. The Prisma `Cdr` row satisfies it. */
export interface CdrOutboxSource {
  id: string;
  callId: string;
  legUuid: string;
  leg: 'A' | 'B';
  fsNode: string;
  sipUser: string | null;
  userId: string | null;
  callerNumber: string | null;
  destinationNumber: string | null;
  startedAt: Date;
  answeredAt: Date | null;
  endedAt: Date;
  billsec: number;
  hangupCause: string;
  disposition: (typeof CDR_DISPOSITIONS)[number];
}

export function buildCdrOutboxPayload(cdr: CdrOutboxSource): CdrOutboxPayload {
  return {
    v: 1,
    cdrId: cdr.id,
    callId: cdr.callId,
    legUuid: cdr.legUuid,
    leg: cdr.leg,
    fsNode: cdr.fsNode,
    sipUser: cdr.sipUser,
    userId: cdr.userId,
    callerNumber: cdr.callerNumber,
    destinationNumber: cdr.destinationNumber,
    startedAt: cdr.startedAt.toISOString(),
    answeredAt: cdr.answeredAt ? cdr.answeredAt.toISOString() : null,
    endedAt: cdr.endedAt.toISOString(),
    billsec: cdr.billsec,
    hangupCause: cdr.hangupCause,
    disposition: cdr.disposition,
  };
}

/** Parses a payload read back from Postgres. Throws on anything the writer could not have produced. */
export function parseOutboxPayload(raw: unknown): CdrOutboxPayload {
  return cdrOutboxPayloadSchema.parse(raw);
}

/** One row of `azidtalk_analytics.cdrs` (see clickhouse.ts). Column names match the table. */
export interface ClickHouseCdrRow {
  tenant_id: string;
  cdr_id: string;
  call_id: string;
  leg_uuid: string;
  leg: 'A' | 'B';
  fs_node: string;
  sip_user: string | null;
  user_id: string | null;
  caller_number: string | null;
  destination_number: string | null;
  started_at: string;
  answered_at: string | null;
  ended_at: string;
  billsec: number;
  hangup_cause: string;
  disposition: string;
  /** The outbox sequence. The ReplacingMergeTree keeps the highest version of a CDR. */
  ingest_seq: number;
}

/** DateTime64(3, 'UTC') text: `YYYY-MM-DD HH:MM:SS.mmm`. */
export function formatClickHouseTime(iso: string): string {
  return new Date(iso).toISOString().replace('T', ' ').replace('Z', '');
}

export function toClickHouseRow(entry: OutboxEntry): ClickHouseCdrRow {
  const p = entry.payload;
  return {
    tenant_id: entry.tenantId,
    cdr_id: p.cdrId,
    call_id: p.callId,
    leg_uuid: p.legUuid,
    leg: p.leg,
    fs_node: p.fsNode,
    sip_user: p.sipUser,
    user_id: p.userId,
    caller_number: p.callerNumber,
    destination_number: p.destinationNumber,
    started_at: formatClickHouseTime(p.startedAt),
    answered_at: p.answeredAt === null ? null : formatClickHouseTime(p.answeredAt),
    ended_at: formatClickHouseTime(p.endedAt),
    billsec: p.billsec,
    hangup_cause: p.hangupCause,
    disposition: p.disposition,
    ingest_seq: entry.seq,
  };
}
