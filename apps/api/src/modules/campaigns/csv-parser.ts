/** A CSV text that RFC 4180 does not allow (unterminated quote, quote inside an unquoted field, text after a closing quote). */
export class CsvParseError extends Error {
  readonly code = 'invalid_csv';

  constructor(message: string) {
    super(message);
    this.name = 'CsvParseError';
  }
}

/**
 * RFC 4180 parser, written here so the API adds no dependency (Sprint 8 task 8.2).
 * - Fields are separated by commas. A field may be quoted; inside quotes a comma, a line break and `""` (an escaped
 *   quote) are literal.
 * - Records end at CRLF or LF. A lone CR also ends a record, which is lenient but unambiguous.
 * - A UTF-8 byte order mark at the start is dropped. No record follows the final line break.
 * - A blank line is one record with one empty field. The caller decides what to do with it.
 * Strict where ambiguity would hide data: a quote in an unquoted field, or text after a closing quote, is refused.
 */
export function parseCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  const n = src.length;
  if (n === 0) return records;

  let record: string[] = [];
  let i = 0;
  while (i < n) {
    let field = '';
    if (src[i] === '"') {
      i++;
      let closed = false;
      while (i < n) {
        const ch = src[i]!;
        if (ch === '"') {
          if (src[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          closed = true;
          i++;
          break;
        }
        field += ch;
        i++;
      }
      if (!closed) throw new CsvParseError('unterminated quoted field');
      const next = src[i];
      if (next !== undefined && next !== ',' && next !== '\n' && next !== '\r') {
        throw new CsvParseError('unexpected character after a closing quote');
      }
    } else {
      while (i < n) {
        const ch = src[i]!;
        if (ch === ',' || ch === '\n' || ch === '\r') break;
        if (ch === '"') throw new CsvParseError('quote inside an unquoted field');
        field += ch;
        i++;
      }
    }
    record.push(field);

    if (i >= n) {
      records.push(record);
      break;
    }
    const sep = src[i]!;
    if (sep === ',') {
      i++;
      // A comma as the last character still ends a field: the record has one more, empty, field.
      if (i >= n) {
        record.push('');
        records.push(record);
        break;
      }
      continue;
    }
    i += sep === '\r' && src[i + 1] === '\n' ? 2 : 1;
    records.push(record);
    record = [];
  }
  return records;
}
