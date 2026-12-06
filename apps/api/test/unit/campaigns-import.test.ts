// Sprint 8 task 8.2: contact-list planning (mapping, E.164 normalization, in-list dedupe, row errors, 50 000 row cap).
import { describe, expect, it } from 'vitest';
import { ImportRejectError, planContactImport } from '../../src/modules/campaigns/contact-import.js';

const HEADER = 'Phone,First,Last,Budget';
const MAPPING = { phone: 'phone', firstName: 'first', lastName: 'last', custom: { budget: 'BUDGET' } } as const;

/** Phone of data row `i` (0-based): unique, valid E.164 (`+1555` and 7 digits). */
const phoneOf = (i: number) => `+1555${String(i).padStart(7, '0')}`;

describe('8.2 contact-list planning', () => {
  it('maps columns by header name (case-insensitive) and keeps custom fields', () => {
    const plan = planContactImport(`${HEADER}\n+1 (555) 010-0001,Ann,Lee,50000\n`, MAPPING);
    expect(plan.totalRows).toBe(1);
    expect(plan.rejects).toEqual([]);
    expect(plan.candidates).toEqual([
      { row: 1, phone: '+15550100001', firstName: 'Ann', lastName: 'Lee', customFields: { budget: '50000' } },
    ]);
  });

  it('reports each rejected row with its data-row number and a closed reason', () => {
    const csv = [HEADER, ',Ann,Lee,1', '0123,Bob,Doe,2', `${phoneOf(7)},Cy,Dee,3`, `${phoneOf(7)},Dup,Ist,4`, `${phoneOf(8)},${'x'.repeat(65)},Long,5`].join('\n');
    const plan = planContactImport(csv, MAPPING);
    expect(plan.rejects).toEqual([
      { row: 1, reason: 'missing_phone' },
      { row: 2, reason: 'invalid_phone' },
      { row: 4, reason: 'duplicate_in_list' },
      { row: 5, reason: 'field_too_long' },
    ]);
    expect(plan.candidates.map((c) => c.row)).toEqual([3]);
  });

  it('never returns the phone number, first or last name inside a rejection', () => {
    const plan = planContactImport(`${HEADER}\n0123,SecretName,Surname,1\n`, MAPPING);
    expect(JSON.stringify(plan.rejects)).not.toMatch(/0123|SecretName|Surname/);
  });

  it('skips blank lines without counting them', () => {
    const plan = planContactImport(`${HEADER}\n\n${phoneOf(1)},A,B,1\n\n`, MAPPING);
    expect(plan.totalRows).toBe(1);
    expect(plan.candidates).toHaveLength(1);
  });

  it('refuses a mapping that names a column the file does not have', () => {
    try {
      planContactImport(`${HEADER}\n${phoneOf(1)},A,B,1\n`, { phone: 'mobile' });
      expect.unreachable('must throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ImportRejectError);
      expect((err as ImportRejectError).code).toBe('mapping_column_missing');
    }
  });

  it('refuses a header name that appears twice', () => {
    try {
      planContactImport('phone,phone\n+15550100001,+15550100002\n', { phone: 'phone' });
      expect.unreachable('must throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ImportRejectError);
      expect((err as ImportRejectError).code).toBe('mapping_ambiguous');
    }
  });

  it('refuses an empty file', () => {
    try {
      planContactImport('', { phone: 'phone' });
      expect.unreachable('must throw');
    } catch (err) {
      expect((err as ImportRejectError).code).toBe('empty_csv');
    }
  });

  it('accepts exactly 50 000 data rows and refuses 50 001', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => `${phoneOf(i)},,,`);
    const ok = planContactImport(['phone,first,last,budget', ...rows(50_000)].join('\n'), { phone: 'phone' });
    expect(ok.totalRows).toBe(50_000);
    expect(ok.candidates).toHaveLength(50_000);

    try {
      planContactImport(['phone,first,last,budget', ...rows(50_001)].join('\n'), { phone: 'phone' });
      expect.unreachable('must throw');
    } catch (err) {
      expect((err as ImportRejectError).code).toBe('too_many_rows');
    }
  });

  it('plans a 10 000 row list with exact per-row errors and in-list duplicates', () => {
    // Row index i (0-based), with 1-based row number i + 1:
    //   i % 250 === 0           -> empty phone            (40 rows)
    //   i % 100 === 99          -> "not a phone"           (100 rows, none of them in the 40 above)
    //   i % 500 === 1 and i > 1 -> phone of row 3 again    (19 rows: duplicates)
    //   everything else         -> a unique valid phone    (9 841 rows)
    const lines = [HEADER];
    for (let i = 0; i < 10_000; i++) {
      let phone = phoneOf(i);
      if (i % 250 === 0) phone = '';
      else if (i % 100 === 99) phone = 'not a phone';
      else if (i % 500 === 1 && i > 1) phone = phoneOf(3);
      lines.push(`${phone},First${i},Last${i},${i}`);
    }
    const plan = planContactImport(lines.join('\n'), MAPPING);

    expect(plan.totalRows).toBe(10_000);
    expect(plan.candidates).toHaveLength(9_841);
    const count = (reason: string) => plan.rejects.filter((r) => r.reason === reason).length;
    expect(count('missing_phone')).toBe(40);
    expect(count('invalid_phone')).toBe(100);
    expect(count('duplicate_in_list')).toBe(19);
    expect(plan.rejects).toHaveLength(159);

    expect(plan.rejects).toContainEqual({ row: 1, reason: 'missing_phone' });
    expect(plan.rejects).toContainEqual({ row: 100, reason: 'invalid_phone' });
    expect(plan.rejects).toContainEqual({ row: 502, reason: 'duplicate_in_list' });
    // Row 4 (i = 3) is the first owner of its phone and must be accepted.
    expect(plan.candidates.find((c) => c.row === 4)?.phone).toBe(phoneOf(3));
    // Custom fields come from the mapped header, row by row.
    expect(plan.candidates.find((c) => c.row === 4)?.customFields).toEqual({ budget: '3' });
  });
});
