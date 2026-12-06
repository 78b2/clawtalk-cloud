// Plain-language text for the campaign API's closed error codes and per-row reasons (Sprint 8). Kept out of the page
// files: a Next.js page may export only its default component and route options.
import { describeApiError } from '../../../lib/api/errors';

export const ERROR_TEXT: Readonly<Record<string, string>> = {
  invalid_caller_id: 'The caller ID must be one of your enabled phone numbers.',
  invalid_ring_group: 'The ring group does not belong to your tenant.',
  campaign_locked: 'This campaign cannot be changed in its current status.',
  campaign_not_ready: 'Start needs a ring group and an enabled caller ID.',
  invalid_transition: 'That status change is not allowed.',
  already_listed: 'That number is already on the list.',
  invalid_phone: 'Enter the number with its country code, for example +1 555 010 0000.',
  invalid_csv: 'The file is not valid CSV. Check quotes and line breaks.',
  empty_csv: 'The file is empty.',
  too_many_rows: 'A list can hold at most 50 000 rows. Split the file and upload it in parts.',
  payload_too_large: 'The file is larger than 2 MB. Split it and upload it in parts.',
  unsupported_media_type: 'Upload a CSV file (text/csv).',
  mapping_column_missing: 'A mapped column name is not in the first row of the file.',
  mapping_ambiguous: 'A mapped column name appears more than once in the first row.',
  bad_request: 'Some of the values are not valid.',
  forbidden: 'You do not have permission for this action.',
};

export const REASON_TEXT: Readonly<Record<string, string>> = {
  missing_phone: 'No phone number',
  invalid_phone: 'Not a phone number with a country code',
  duplicate_in_list: 'Repeats a number earlier in the file',
  field_too_long: 'A name or custom value is too long',
  dnc_listed: 'On a Do-Not-Call list',
};

export const messageFor = (err: unknown): string => describeApiError(err, { codes: ERROR_TEXT });
