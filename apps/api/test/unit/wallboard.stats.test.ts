// Sprint 7 (7.2, 7.4): how queued calls are counted and summarized for the wallboard.
import { describe, expect, it } from 'vitest';
import { classifyQueueCall, summarize, utcDay } from '../../src/modules/wallboard/wallboard.stats.js';

describe('classifyQueueCall', () => {
  const goal = 20;
  it('answered within the goal counts toward the service level; a slower answer does not', () => {
    expect(classifyQueueCall({ waitMs: 20_000, slaSeconds: goal, callerGone: false })).toBe('answered_in_sla');
    expect(classifyQueueCall({ waitMs: 20_001, slaSeconds: goal, callerGone: false })).toBe('answered_late');
    // An answer counts even if the caller then left: the agent did answer it.
    expect(classifyQueueCall({ waitMs: 3_000, slaSeconds: goal, callerGone: true })).toBe('answered_in_sla');
  });

  it('a caller who hangs up before anyone answers is abandoned; otherwise nobody answered', () => {
    expect(classifyQueueCall({ waitMs: null, slaSeconds: goal, callerGone: true })).toBe('abandoned');
    expect(classifyQueueCall({ waitMs: null, slaSeconds: goal, callerGone: false })).toBe('unanswered');
  });
});

describe('summarize', () => {
  it('reports null, not zero, where a share has no base', () => {
    const m = summarize({ now: 1_000_000, waiting: [], counters: {} });
    expect(m).toEqual({
      waitingNow: 0,
      oldestWaitSec: 0,
      offeredToday: 0,
      answeredToday: 0,
      abandonedToday: 0,
      unansweredToday: 0,
      avgWaitSec: null,
      slaPct: null,
      abandonRatePct: null,
    });
  });

  it('computes the waiting age, the average wait and the shares', () => {
    const m = summarize({
      now: 100_000,
      waiting: [70_000, 90_000],
      counters: { offered: '10', answered_in_sla: '6', answered_late: '2', abandoned: '1', unanswered: '1', wait_ms_sum: '64000' },
    });
    expect(m.waitingNow).toBe(2);
    expect(m.oldestWaitSec).toBe(30);
    expect(m.answeredToday).toBe(8);
    expect(m.avgWaitSec).toBe(8);
    expect(m.slaPct).toBe(60);
    expect(m.abandonRatePct).toBe(10);
  });

  it('ignores garbage counters instead of reporting them', () => {
    const m = summarize({ now: 1, waiting: [], counters: { offered: 'NaN', answered_in_sla: '-4', abandoned: '2.9' } });
    expect(m.offeredToday).toBe(0);
    expect(m.abandonedToday).toBe(2);
  });
});

describe('utcDay', () => {
  it('names the UTC day, so counters roll over at midnight UTC', () => {
    expect(utcDay(new Date('2026-12-03T23:59:59Z'))).toBe('20261203');
    expect(utcDay(new Date('2026-12-04T00:00:00Z'))).toBe('20261204');
  });
});
