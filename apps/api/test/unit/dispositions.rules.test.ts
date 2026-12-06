// Sprint 8 (8.6-8.8): pure disposition rules. No Redis, no PostgreSQL, no Nest.
import { describe, expect, it } from 'vitest';
import { DISPOSITION_CODES, type DispositionCode } from '@azidtalk/shared-types';
import {
  buildCampaignAnalytics,
  callbackQueueKey,
  callbackScore,
  canDialNext,
  isConnectedDisposition,
  isDispositionCode,
  parseLocalDateTime,
  validateCallbackTime,
  zonedLocalToUtcMs,
  type AgentDialingState,
} from '../../src/modules/dispositions/disposition.rules.js';

const NOW = Date.parse('2026-12-03T10:00:00Z');
const pending = { callUuid: '6f1d2c3e-4b5a-4c6d-8e7f-901234567890', campaignId: 'c', contactId: 'k' };

describe('8.6 disposition codes and the dial gate', () => {
  it('the code list is closed and exactly the six codes from the vault', () => {
    expect([...DISPOSITION_CODES]).toEqual(['SALE', 'INTERESTED', 'CALLBACK', 'NOT_INTERESTED', 'DNC', 'NO_ANSWER']);
  });

  it('accepts only exact codes', () => {
    for (const code of DISPOSITION_CODES) expect(isDispositionCode(code)).toBe(true);
    for (const bad of ['sale', 'Sale', '', ' SALE', 'NO ANSWER', 'DNC_SUPPRESSED', null, undefined, 1]) {
      expect(isDispositionCode(bad)).toBe(false);
    }
  });

  it('NO_ANSWER is the only code that does not count as a connected call', () => {
    const connected = DISPOSITION_CODES.filter((c) => isConnectedDisposition(c));
    expect(connected).toEqual(['SALE', 'INTERESTED', 'CALLBACK', 'NOT_INTERESTED', 'DNC']);
    expect(isConnectedDisposition('NO_ANSWER')).toBe(false);
  });

  it('canDialNext is false while a disposition is pending and true only when none is', () => {
    const idle: AgentDialingState = { pendingDisposition: null };
    const busy: AgentDialingState = { pendingDisposition: pending };
    expect(canDialNext(idle)).toBe(true);
    expect(canDialNext(busy)).toBe(false);
  });

  it('canDialNext fails closed on a malformed agent state', () => {
    expect(canDialNext(undefined as unknown as AgentDialingState)).toBe(false);
    expect(canDialNext({} as unknown as AgentDialingState)).toBe(false);
    expect(canDialNext({ pendingDisposition: undefined } as unknown as AgentDialingState)).toBe(false);
  });
});

describe('8.7 callback time: parsing and time zones', () => {
  it('parses local wall-clock times only, with optional seconds', () => {
    expect(parseLocalDateTime('2026-12-10T09:00')).toEqual({ y: 2026, mo: 12, d: 10, h: 9, mi: 0, s: 0 });
    expect(parseLocalDateTime('2026-12-10T09:00:30')).toEqual({ y: 2026, mo: 12, d: 10, h: 9, mi: 0, s: 30 });
    for (const bad of [
      '2026-12-10 09:00',
      '2026-12-10T09:00Z',
      '2026-12-10T09:00+01:00',
      '2026-02-30T09:00',
      '2026-12-10T24:00',
      '2026-12-10T9:00',
      '2026-12-10T09:60',
      '',
    ]) {
      expect(parseLocalDateTime(bad), bad).toBeNull();
    }
  });

  it('converts a local time to UTC with the tenant zone, including DST', () => {
    const at = (local: string, tz: string) => zonedLocalToUtcMs(parseLocalDateTime(local)!, tz);
    expect(at('2026-12-10T09:00', 'America/New_York')).toBe(Date.UTC(2026, 11, 10, 14, 0));
    expect(at('2026-07-01T09:00', 'America/New_York')).toBe(Date.UTC(2026, 6, 1, 13, 0));
    expect(at('2026-12-10T09:00', 'Asia/Kolkata')).toBe(Date.UTC(2026, 11, 10, 3, 30));
    expect(at('2026-12-10T09:00', 'UTC')).toBe(Date.UTC(2026, 11, 10, 9, 0));
  });

  it('a local time that does not exist (spring-forward gap) converts to null', () => {
    expect(zonedLocalToUtcMs(parseLocalDateTime('2027-03-14T02:30')!, 'America/New_York')).toBeNull();
  });

  it('an unknown IANA zone is an error, not a silent UTC', () => {
    expect(() => zonedLocalToUtcMs(parseLocalDateTime('2026-12-10T09:00')!, 'Mars/Olympus')).toThrow(RangeError);
  });
});

describe('8.7 callback time: validation rules', () => {
  it('accepts a future time in the tenant zone and returns its UTC instant', () => {
    // New York is UTC-5 in December: 05:30 local is 10:30 UTC, 30 minutes after NOW.
    expect(validateCallbackTime('2026-12-03T05:30', 'America/New_York', NOW)).toEqual({
      ok: true,
      atMs: Date.UTC(2026, 11, 3, 10, 30),
    });
  });

  it('refuses a time that is not strictly in the future (in the tenant zone)', () => {
    expect(validateCallbackTime('2026-12-03T04:59', 'America/New_York', NOW)).toEqual({ ok: false, reason: 'past' });
    // Exactly now is not in the future.
    expect(validateCallbackTime('2026-12-03T05:00', 'America/New_York', NOW)).toEqual({ ok: false, reason: 'past' });
  });

  it('the time zone decides "past": 22:00 in Auckland is already gone when it is 10:00 UTC', () => {
    // Auckland is UTC+13 in December: 2026-12-03T22:00 local is 09:00 UTC, before NOW.
    expect(validateCallbackTime('2026-12-03T22:00', 'Pacific/Auckland', NOW)).toEqual({ ok: false, reason: 'past' });
    expect(validateCallbackTime('2026-12-03T23:30', 'Pacific/Auckland', NOW)).toMatchObject({ ok: true });
  });

  it('allows up to 30 calendar days in the tenant zone and refuses the 31st', () => {
    expect(validateCallbackTime('2027-01-02T09:00', 'America/New_York', NOW)).toMatchObject({ ok: true });
    // 30 calendar days, but later than 30 * 24 h after NOW: the rule counts calendar days in the tenant zone.
    expect(validateCallbackTime('2027-01-02T23:59', 'America/New_York', NOW)).toMatchObject({ ok: true });
    expect(validateCallbackTime('2027-01-03T09:00', 'America/New_York', NOW)).toEqual({ ok: false, reason: 'too_far' });
  });

  it('counts the 30 days from the tenant calendar day, not the UTC day', () => {
    // Tokyo is UTC+9: 23:30 UTC on Dec 3 is already Dec 4 08:30 in Tokyo, so 2027-01-03 is exactly 30 days away.
    const lateUtc = Date.parse('2026-12-03T23:30:00Z');
    expect(validateCallbackTime('2027-01-03T09:00', 'Asia/Tokyo', lateUtc)).toMatchObject({ ok: true });
    expect(validateCallbackTime('2027-01-03T09:00', 'UTC', lateUtc)).toEqual({ ok: false, reason: 'too_far' });
  });

  it('refuses a malformed time with reason format', () => {
    for (const bad of ['2026-12-03 10:00', '2026-12-03T10:00Z', '2026-02-30T10:00', 'tomorrow', '']) {
      expect(validateCallbackTime(bad, 'UTC', NOW), bad).toEqual({ ok: false, reason: 'format' });
    }
  });

  it('refuses a local time that does not exist on that day in the tenant zone', () => {
    const nearDst = Date.UTC(2027, 2, 13, 12, 0);
    expect(validateCallbackTime('2027-03-14T02:30', 'America/New_York', nearDst)).toEqual({
      ok: false,
      reason: 'nonexistent_local_time',
    });
  });
});

describe('8.7 Redis queue contract', () => {
  it('the queue key is the dialer key dialer:<tenant>:<campaign>', () => {
    expect(callbackQueueKey('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222')).toBe(
      'dialer:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222',
    );
  });

  it('the score is the dialer score: epoch milliseconds', () => {
    expect(callbackScore(Date.UTC(2026, 11, 10, 14, 0, 45, 900))).toBe(Date.UTC(2026, 11, 10, 14, 0, 45, 900));
  });
});

describe('8.8 campaign analytics: hand count', () => {
  // Hand count for this set of dispositions (one row per call, five calls, four contacts):
  //   contact k1: NO_ANSWER by Ada, then SALE by Ada     -> attempted, reached
  //   contact k2: NO_ANSWER by Bo                         -> attempted, not reached
  //   contact k3: CALLBACK by Bo                          -> attempted, reached
  //   contact k4: DNC by an agent whose user was deleted  -> attempted, reached
  // calls placed 5, calls connected 3 (SALE, CALLBACK, DNC), contacts attempted 4, reached 3.
  // contact rate 3/4 = 75.0 %, connection rate 3/5 = 60.0 %.
  const rows = [
    { agentUserId: 'u-ada', agentName: 'Ada Lovelace', disposition: 'NO_ANSWER' as DispositionCode, n: 1 },
    { agentUserId: 'u-ada', agentName: 'Ada Lovelace', disposition: 'SALE' as DispositionCode, n: 1 },
    { agentUserId: 'u-bo', agentName: 'Bo Diddley', disposition: 'NO_ANSWER' as DispositionCode, n: 1 },
    { agentUserId: 'u-bo', agentName: 'Bo Diddley', disposition: 'CALLBACK' as DispositionCode, n: 1 },
    { agentUserId: null, agentName: null, disposition: 'DNC' as DispositionCode, n: 1 },
  ];
  const totals = { calls: 5, connectedCalls: 3, contactsAttempted: 4, contactsReached: 3 };

  it('computes the rates and the code breakdown from the hand count', () => {
    const out = buildCampaignAnalytics({ campaignId: 'camp-1', totals, agentRows: rows });
    expect(out).toMatchObject({
      campaignId: 'camp-1',
      contactsAttempted: 4,
      contactsReached: 3,
      contactRatePct: 75,
      callsPlaced: 5,
      callsConnected: 3,
      connectionRatePct: 60,
    });
    expect(out.dispositions).toEqual({ SALE: 1, INTERESTED: 0, CALLBACK: 1, NOT_INTERESTED: 0, DNC: 1, NO_ANSWER: 2 });
  });

  it('breaks the counts down per agent; the unknown agent sorts last', () => {
    const out = buildCampaignAnalytics({ campaignId: 'camp-1', totals, agentRows: rows });
    expect(out.agents).toEqual([
      {
        agentUserId: 'u-ada',
        agentName: 'Ada Lovelace',
        calls: 2,
        dispositions: { SALE: 1, INTERESTED: 0, CALLBACK: 0, NOT_INTERESTED: 0, DNC: 0, NO_ANSWER: 1 },
      },
      {
        agentUserId: 'u-bo',
        agentName: 'Bo Diddley',
        calls: 2,
        dispositions: { SALE: 0, INTERESTED: 0, CALLBACK: 1, NOT_INTERESTED: 0, DNC: 0, NO_ANSWER: 1 },
      },
      {
        agentUserId: null,
        agentName: null,
        calls: 1,
        dispositions: { SALE: 0, INTERESTED: 0, CALLBACK: 0, NOT_INTERESTED: 0, DNC: 1, NO_ANSWER: 0 },
      },
    ]);
  });

  it('an empty campaign has no rates (null, never 0 or NaN)', () => {
    const out = buildCampaignAnalytics({
      campaignId: 'camp-empty',
      totals: { calls: 0, connectedCalls: 0, contactsAttempted: 0, contactsReached: 0 },
      agentRows: [],
    });
    expect(out).toMatchObject({ contactRatePct: null, connectionRatePct: null, callsPlaced: 0, agents: [] });
    expect(Object.values(out.dispositions)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('rounds the percentages to one decimal', () => {
    const out = buildCampaignAnalytics({
      campaignId: 'c',
      totals: { calls: 3, connectedCalls: 1, contactsAttempted: 3, contactsReached: 2 },
      agentRows: [],
    });
    expect(out.connectionRatePct).toBe(33.3);
    expect(out.contactRatePct).toBe(66.7);
  });
});
