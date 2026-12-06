import { CONTACT_IMPORT_MAX_ROWS, type ContactImportMapping, type ContactRowReason } from '@azidtalk/shared-types';
import { parseCsv } from './csv-parser.js';
import { normalizePhone } from './phone-normalizer.js';

export type ImportRejectCode = 'empty_csv' | 'invalid_csv' | 'too_many_rows' | 'mapping_column_missing' | 'mapping_ambiguous';

/** The whole file is refused (no row is imported). Row problems are not this error: they are per-row rejections. */
export class ImportRejectError extends Error {
  constructor(readonly code: ImportRejectCode) {
    super(code);
    this.name = 'ImportRejectError';
  }
}

export interface ImportCandidate {
  /** 1-based data row (the header is not counted). */
  readonly row: number;
  readonly phone: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly customFields: Readonly<Record<string, string>>;
}

/** A row refused inside the file. Carries the row number and a reason, never the values. */
export interface ImportRejection {
  readonly row: number;
  readonly reason: Exclude<ContactRowReason, 'dnc_listed'>;
}

export interface ImportPlan {
  /** Non-blank data rows: `totalRows === candidates.length + rejects.length`. */
  readonly totalRows: number;
  readonly candidates: readonly ImportCandidate[];
  readonly rejects: readonly ImportRejection[];
}

const NAME_MAX_LENGTH = 64;
const CUSTOM_VALUE_MAX_LENGTH = 200;

function columnIndex(header: readonly string[], name: string): number {
  const wanted = name.trim().toLowerCase();
  const hits: number[] = [];
  header.forEach((h, i) => {
    if (h.trim().toLowerCase() === wanted) hits.push(i);
  });
  if (hits.length === 0) throw new ImportRejectError('mapping_column_missing');
  if (hits.length > 1) throw new ImportRejectError('mapping_ambiguous');
  return hits[0]!;
}

/**
 * Pure planning of a contact-list upload (task 8.2): parse, map columns by header name, normalize each phone to E.164,
 * and refuse rows one by one. The first occurrence of a phone in the file wins; later ones are `duplicate_in_list`.
 * DNC and "already in the campaign" need the database, so the service checks those per batch, after this plan.
 */
export function planContactImport(csvText: string, mapping: ContactImportMapping): ImportPlan {
  let records: string[][];
  try {
    records = parseCsv(csvText);
  } catch {
    throw new ImportRejectError('invalid_csv');
  }
  if (records.length === 0) throw new ImportRejectError('empty_csv');

  const header = records[0]!;
  const phoneIdx = columnIndex(header, mapping.phone);
  const firstIdx = mapping.firstName === undefined ? -1 : columnIndex(header, mapping.firstName);
  const lastIdx = mapping.lastName === undefined ? -1 : columnIndex(header, mapping.lastName);
  const custom = Object.entries(mapping.custom ?? {}).map(([key, column]) => ({ key, idx: columnIndex(header, column) }));

  // A blank line is one record with one empty field: it is skipped and not counted.
  const data = records.slice(1).filter((r) => !(r.length === 1 && r[0] === ''));
  if (data.length > CONTACT_IMPORT_MAX_ROWS) throw new ImportRejectError('too_many_rows');

  const seen = new Set<string>();
  const candidates: ImportCandidate[] = [];
  const rejects: ImportRejection[] = [];
  data.forEach((cells, index) => {
    const row = index + 1;
    const cell = (i: number) => (cells[i] ?? '').trim();

    const raw = cell(phoneIdx);
    if (raw === '') {
      rejects.push({ row, reason: 'missing_phone' });
      return;
    }
    const phone = normalizePhone(raw);
    if (phone === null) {
      rejects.push({ row, reason: 'invalid_phone' });
      return;
    }
    if (seen.has(phone)) {
      rejects.push({ row, reason: 'duplicate_in_list' });
      return;
    }

    const firstName = firstIdx === -1 ? '' : cell(firstIdx);
    const lastName = lastIdx === -1 ? '' : cell(lastIdx);
    const customFields: Record<string, string> = {};
    let tooLong = firstName.length > NAME_MAX_LENGTH || lastName.length > NAME_MAX_LENGTH;
    for (const field of custom) {
      const value = cell(field.idx);
      if (value.length > CUSTOM_VALUE_MAX_LENGTH) tooLong = true;
      else if (value !== '') customFields[field.key] = value;
    }
    if (tooLong) {
      rejects.push({ row, reason: 'field_too_long' });
      return;
    }

    seen.add(phone);
    candidates.push({ row, phone, firstName: firstName || null, lastName: lastName || null, customFields });
  });

  return { totalRows: data.length, candidates, rejects };
}
