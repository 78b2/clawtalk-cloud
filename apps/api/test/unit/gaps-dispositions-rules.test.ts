// QA gap test for the callback time rule (Sprint 8 task 8.7, vault 30 section 2 D3). Pure, no I/O.
import { describe, expect, it } from 'vitest';
import { validateCallbackTime } from '../../src/modules/dispositions/disposition.rules.js';

describe('gap: callback time in the autumn DST overlap (vault 30 D3)', () => {
  it('a local time that occurs twice (the repeated hour) is accepted, not refused as nonexistent, and resolves to one instant every time', () => {
    // America/New_York repeats 01:00 to 01:59 on 2026-11-01: 01:30 happens once at 05:30Z (EDT) and once at 06:30Z (EST).
    const now = Date.parse('2026-10-30T12:00:00Z');
    const first = validateCallbackTime('2026-11-01T01:30', 'America/New_York', now);
    const second = validateCallbackTime('2026-11-01T01:30', 'America/New_York', now);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect([Date.UTC(2026, 10, 1, 5, 30), Date.UTC(2026, 10, 1, 6, 30)]).toContain(first.atMs);
    expect(second).toEqual(first);
  });
});
