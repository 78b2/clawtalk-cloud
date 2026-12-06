// Spec 21 D20, D22 & §11.1 ESL mapper + disposition table (U).
//
// CONTRACT (QA, Sprint 3) for WP4 (`apps/api/src/modules/telephony/esl/esl-mapper.ts`):
// - Exports `mapDisposition(answeredAt: Date | null, hangupCause: string): CdrDisposition`
// - Exports `class EslEventMapper`:
//     constructor(resolveTenantId: (slug: string) => Promise<TenantId | null> | TenantId | null)
//     map(headers: Record<string, string>, node: string): Promise<CallEvent | null>
//     readonly stats: { droppedMissingSlug: number; droppedUnknownSlug: number; droppedInvalidPayload: number }
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { TenantId } from '../../src/database/tenant-id.js';
import { EslEventMapper, mapDisposition } from '../../src/modules/telephony/esl/esl-mapper.js';

describe('3 EslEventMapper & dispositions (D20, D22)', () => {
  const tid = randomUUID() as TenantId;

  it('maps dispositions deterministically', () => {
    const answered = new Date('2026-11-25T10:00:05.000Z');
    expect(mapDisposition(answered, 'NORMAL_CLEARING')).toBe('ANSWERED');
    expect(mapDisposition(answered, 'ORIGINATOR_CANCEL')).toBe('ANSWERED');
    expect(mapDisposition(null, 'USER_BUSY')).toBe('BUSY');
    expect(mapDisposition(null, 'NO_ANSWER')).toBe('NO_ANSWER');
    expect(mapDisposition(null, 'NO_USER_RESPONSE')).toBe('NO_ANSWER');
    expect(mapDisposition(null, 'ALLOTTED_TIMEOUT')).toBe('NO_ANSWER');
    expect(mapDisposition(null, 'ORIGINATOR_CANCEL')).toBe('CANCELED');
    for (const c of ['CALL_REJECTED', 'UNALLOCATED_NUMBER', 'NORMAL_CLEARING', 'MEDIA_TIMEOUT', 'UNKNOWN']) {
      expect(mapDisposition(null, c), c).toBe('FAILED');
    }
  });

  it('takes the tenant ONLY from `variable_azid_tenant_slug`, ignoring `variable_sip_h_X-AZ-Tenant`', async () => {
    const resolve = vi.fn(async (slug: string) => (slug === 'devtest' ? tid : null));
    const mapper = new EslEventMapper(resolve);
    const callId = randomUUID();
    const ev = await mapper.map(
      {
        'Event-Name': 'CHANNEL_CREATE',
        'Event-Date-Timestamp': '1764000000123000',
        'Unique-ID': callId,
        variable_azid_call_id: callId,
        variable_azid_tenant_slug: 'devtest',
        'variable_sip_h_X-AZ-Tenant': 'devother',
        variable_azid_sip_user: 'devtest-1001',
        'Caller-Caller-ID-Number': 'devtest-1001',
        'Caller-Destination-Number': '9196',
      },
      '127.0.0.1:8021',
    );
    expect(resolve).toHaveBeenCalledWith('devtest');
    expect(ev).toMatchObject({
      type: 'call.started',
      tenantId: tid,
      callId,
      legId: callId,
      leg: 'A',
      sipUser: 'devtest-1001',
      caller: 'devtest-1001',
      destination: '9196',
      node: '127.0.0.1:8021',
    });
    expect(ev!.at.getTime()).toBe(1764000000123);
  });

  it('drops and counts events with missing or invalid/unknown `azid_tenant_slug` (even if sip_h header is set)', async () => {
    const mapper = new EslEventMapper((s: string) => (s === 'devtest' ? tid : null));
    const callId = randomUUID();

    // Missing variable_azid_tenant_slug
    expect(
      await mapper.map(
        { 'Event-Name': 'CHANNEL_CREATE', 'Unique-ID': callId, variable_azid_call_id: callId, 'variable_sip_h_X-AZ-Tenant': 'devtest' },
        'fs1:8021',
      ),
    ).toBeNull();
    expect(mapper.stats.droppedMissingSlug).toBe(1);

    // Invalid slug syntax or unknown slug
    expect(
      await mapper.map(
        { 'Event-Name': 'CHANNEL_CREATE', 'Unique-ID': callId, variable_azid_call_id: callId, variable_azid_tenant_slug: 'BAD SLUG' },
        'fs1:8021',
      ),
    ).toBeNull();
    expect(
      await mapper.map(
        { 'Event-Name': 'CHANNEL_CREATE', 'Unique-ID': callId, variable_azid_call_id: callId, variable_azid_tenant_slug: 'unknown' },
        'fs1:8021',
      ),
    ).toBeNull();
    expect(mapper.stats.droppedUnknownSlug).toBe(2);
  });

  it('detects A vs B leg, converts µs timestamps (`0` -> null), and nulls `sipUser` if prefix != slug', async () => {
    const mapper = new EslEventMapper(() => tid);
    const callId = randomUUID();
    const legBId = randomUUID();
    const ev = await mapper.map(
      {
        'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
        'Event-Date-Timestamp': '1764000010000000',
        'Unique-ID': legBId,
        variable_azid_call_id: callId,
        variable_azid_tenant_slug: 'devtest',
        // Cross-tenant sip_user must be nulled out.
        variable_azid_sip_user: 'devother-1001',
        'Caller-Caller-ID-Number': 'devtest-1001',
        'Caller-Destination-Number': '1002',
        'Caller-Channel-Created-Time': '1764000000000000',
        'Caller-Channel-Answered-Time': '0',
        'Caller-Channel-Hangup-Time': '1764000010000000',
        'Hangup-Cause': 'NO_ANSWER',
        variable_billsec: '0',
      },
      '127.0.0.1:8021',
    );
    expect(ev).toMatchObject({
      type: 'call.hungup',
      tenantId: tid,
      callId,
      legId: legBId,
      leg: 'B',
      sipUser: null,
      cause: 'NO_ANSWER',
      answeredAt: null,
      billsec: 0,
    });
    if (ev?.type === 'call.hungup') {
      expect(ev.startedAt.getTime()).toBe(1764000000000);
      expect(ev.endedAt.getTime()).toBe(1764000010000);
    }
  });
});
