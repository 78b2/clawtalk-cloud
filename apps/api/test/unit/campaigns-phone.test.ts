// Sprint 8 task 8.2: phone numbers become E.164-like digits (`+` and 8 to 15 digits, first digit 1-9) or are refused.
import { describe, expect, it } from 'vitest';
import { normalizePhone } from '../../src/modules/campaigns/phone-normalizer.js';

describe('8.2 phone normalizer', () => {
  it.each([
    ['+1 (555) 019-9000', '+15550199000'],
    ['+15550199000', '+15550199000'],
    ['15550199000', '+15550199000'],
    ['0044 20 7946 0958', '+442079460958'],
    ['+44.20.7946.0958', '+442079460958'],
    ['  +49 30 1234567  ', '+49301234567'],
    ['+1-555-019-9000', '+15550199000'],
  ])('normalizes %j to %s', (raw, e164) => {
    expect(normalizePhone(raw)).toBe(e164);
  });

  it.each([
    '',
    '   ',
    '+',
    '0123456789',
    '+0123456789',
    '+1 555 abc',
    '+1 555 019 9000 ext 3',
    '1555 019 9000 x12',
    '555-0199',
    '+1234567',
    '+1234567890123456',
    '++15550199000',
    '+1+555',
    "+1555';--",
  ])('refuses %j', (raw) => {
    expect(normalizePhone(raw)).toBeNull();
  });

  it('refuses an over-long input before parsing it', () => {
    expect(normalizePhone('1'.repeat(41))).toBeNull();
  });
});
