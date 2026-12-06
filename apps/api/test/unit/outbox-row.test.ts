// Sprint 7 task 7.8 (D22): outbox payload, ClickHouse row mapping and retry schedule (U).
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { TenantId } from '../../src/database/tenant-id.js';
import {
  buildCdrOutboxPayload,
  formatClickHouseTime,
  parseOutboxPayload,
  retryDelayMs,
  toClickHouseRow,
  type CdrOutboxSource,
} from '../../src/modules/outbox/outbox-row.js';

function cdrSource(overrides: Partial<CdrOutboxSource> = {}): CdrOutboxSource {
  return {
    id: randomUUID(),
    callId: randomUUID(),
    legUuid: randomUUID(),
    leg: 'A',
    fsNode: '10.0.10.10:8021',
    sipUser: 'devtest-1001',
    userId: randomUUID(),
    callerNumber: 'devtest-1001',
    destinationNumber: '1002',
    startedAt: new Date('2026-12-02T09:05:00.000Z'),
    answeredAt: new Date('2026-12-02T09:05:10.250Z'),
    endedAt: new Date('2026-12-02T09:05:40.000Z'),
    billsec: 30,
    hangupCause: 'NORMAL_CLEARING',
    disposition: 'ANSWERED',
    ...overrides,
  };
}

describe('7.8 outbox row mapping (D22)', () => {
  it('retries back off 1 s, 2 s, 4 s and so on, capped at 60 s', () => {
    expect(retryDelayMs(1)).toBe(1_000);
    expect(retryDelayMs(2)).toBe(2_000);
    expect(retryDelayMs(3)).toBe(4_000);
    expect(retryDelayMs(7)).toBe(60_000);
    expect(retryDelayMs(50)).toBe(60_000);
    expect(retryDelayMs(0)).toBe(1_000);
  });

  it('the payload carries exactly the CDR fields, as ISO strings, with a version number and nothing else', () => {
    const cdr = cdrSource();
    const payload = buildCdrOutboxPayload(cdr);

    expect(payload).toEqual({
      v: 1,
      cdrId: cdr.id,
      callId: cdr.callId,
      legUuid: cdr.legUuid,
      leg: 'A',
      fsNode: '10.0.10.10:8021',
      sipUser: 'devtest-1001',
      userId: cdr.userId,
      callerNumber: 'devtest-1001',
      destinationNumber: '1002',
      startedAt: '2026-12-02T09:05:00.000Z',
      answeredAt: '2026-12-02T09:05:10.250Z',
      endedAt: '2026-12-02T09:05:40.000Z',
      billsec: 30,
      hangupCause: 'NORMAL_CLEARING',
      disposition: 'ANSWERED',
    });
    expect(parseOutboxPayload(JSON.parse(JSON.stringify(payload)))).toEqual(payload);
  });

  it('rejects a payload it cannot trust: wrong version, missing CDR id, or an unknown disposition', () => {
    const good = buildCdrOutboxPayload(cdrSource());
    expect(() => parseOutboxPayload({ ...good, v: 2 })).toThrow();
    expect(() => parseOutboxPayload({ ...good, cdrId: undefined })).toThrow();
    expect(() => parseOutboxPayload({ ...good, disposition: 'MAYBE' })).toThrow();
  });

  it('maps a payload to a ClickHouse row: UTC timestamps with milliseconds, nulls kept, ingest_seq from the outbox', () => {
    const cdr = cdrSource();
    const tenantId = randomUUID() as TenantId;
    const row = toClickHouseRow({ seq: 42, tenantId, cdrId: cdr.id, payload: buildCdrOutboxPayload(cdr) });

    expect(row).toEqual({
      tenant_id: tenantId,
      cdr_id: cdr.id,
      call_id: cdr.callId,
      leg_uuid: cdr.legUuid,
      leg: 'A',
      fs_node: '10.0.10.10:8021',
      sip_user: 'devtest-1001',
      user_id: cdr.userId,
      caller_number: 'devtest-1001',
      destination_number: '1002',
      started_at: '2026-12-02 09:05:00.000',
      answered_at: '2026-12-02 09:05:10.250',
      ended_at: '2026-12-02 09:05:40.000',
      billsec: 30,
      hangup_cause: 'NORMAL_CLEARING',
      disposition: 'ANSWERED',
      ingest_seq: 42,
    });

    const unanswered = toClickHouseRow({
      seq: 43,
      tenantId,
      cdrId: cdr.id,
      payload: buildCdrOutboxPayload(cdrSource({ answeredAt: null, sipUser: null, userId: null, billsec: 0 })),
    });
    expect(unanswered.answered_at).toBeNull();
    expect(unanswered.sip_user).toBeNull();
    expect(unanswered.user_id).toBeNull();
  });

  it('formats a Date as the DateTime64(3) text ClickHouse reads: UTC, space separator, three decimals', () => {
    expect(formatClickHouseTime('2026-12-03T23:59:59.007Z')).toBe('2026-12-03 23:59:59.007');
  });
});
