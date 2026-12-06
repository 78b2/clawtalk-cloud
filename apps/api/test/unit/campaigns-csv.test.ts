// Sprint 8 task 8.2: our own RFC 4180 parser (no new dependency).
import { describe, expect, it } from 'vitest';
import { CsvParseError, parseCsv } from '../../src/modules/campaigns/csv-parser.js';

describe('8.2 RFC 4180 CSV parser', () => {
  it('parses rows with LF and CRLF line endings', () => {
    expect(parseCsv('a,b\n1,2\r\n3,4')).toEqual([
      ['a', 'b'],
      ['1', '2'],
      ['3', '4'],
    ]);
  });

  it('keeps commas, doubled quotes and line breaks inside quoted fields', () => {
    expect(parseCsv('name,note\r\n"Doe, Jane","say ""hi""\nthen leave"\r\n')).toEqual([
      ['name', 'note'],
      ['Doe, Jane', 'say "hi"\nthen leave'],
    ]);
  });

  it('keeps empty fields, including a trailing one', () => {
    expect(parseCsv('a,,c\n,b,\n')).toEqual([
      ['a', '', 'c'],
      ['', 'b', ''],
    ]);
  });

  it('strips a UTF-8 byte order mark', () => {
    expect(parseCsv('﻿phone,first\n+15550101,Ann')).toEqual([
      ['phone', 'first'],
      ['+15550101', 'Ann'],
    ]);
  });

  it('does not emit a record for the text after the final line break', () => {
    expect(parseCsv('a\n')).toEqual([['a']]);
  });

  it('returns no records for an empty text', () => {
    expect(parseCsv('')).toEqual([]);
  });

  it('keeps a blank line as one empty field, so the planner can skip it', () => {
    expect(parseCsv('a\n\nb')).toEqual([['a'], [''], ['b']]);
  });

  it('rejects an unterminated quoted field', () => {
    expect(() => parseCsv('a,"b\n')).toThrow(CsvParseError);
  });

  it('rejects a quote inside an unquoted field', () => {
    expect(() => parseCsv('a,b"c\n')).toThrow(CsvParseError);
  });

  it('rejects characters between a closing quote and the next delimiter', () => {
    expect(() => parseCsv('"a"b,c\n')).toThrow(CsvParseError);
  });
});
