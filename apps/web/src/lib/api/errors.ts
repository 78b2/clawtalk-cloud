// Plain-language text for API failures. Pages show these strings, never the raw response body or a bare error code.
// A page may pass its own `codes` (its closed list of server codes); anything else falls back to the HTTP status.
import { ApiClientError } from './client';

export const GENERIC_FALLBACK = 'Something went wrong. Try again.';
const NETWORK_TEXT = 'Cannot reach the server. Check your connection and try again.';

/** Codes that mean the same thing on every page. */
const COMMON_CODES: Readonly<Record<string, string>> = {
  unauthorized: 'Your session has ended. Sign in again.',
  forbidden: 'You do not have permission for this action.',
  not_found: 'That item was not found. It may have been removed.',
  bad_request: 'Some of the values are not valid.',
  payload_too_large: 'The file is larger than the limit. Split it and try again.',
  provider_unavailable: 'The service is unavailable right now. Try again later.',
};

const STATUS_TEXT = (status: number): string | undefined => {
  if (status === 401) return 'Your session has ended. Sign in again.';
  if (status === 403) return 'You do not have permission for this action.';
  if (status === 404) return 'That item was not found. It may have been removed.';
  if (status === 409) return 'That conflicts with the current state. Refresh the page and try again.';
  if (status === 413) return 'The file is larger than the limit. Split it and try again.';
  if (status === 429) return 'Too many requests. Wait a moment and try again.';
  if (status === 400 || status === 422) return 'Some of the values are not valid.';
  if (status >= 500) return 'The server had a problem. Try again shortly.';
  return undefined;
};

/** The text for a known code, or undefined. Only own keys count, so `constructor` or `toString` never match. */
const textFor = (table: Readonly<Record<string, string>> | undefined, code: string | null): string | undefined => {
  if (table === undefined || code === null || !Object.prototype.hasOwnProperty.call(table, code)) return undefined;
  const text: string | undefined = table[code];
  return text;
};

/** A sentence a person can read: no braces, quotes or markup, and not a bare code such as `campaign_locked`. */
const isPlainSentence = (text: string): boolean =>
  text.length > 0 && text.length <= 200 && !/[{}[\]"<>]/.test(text) && !/^[a-z0-9_]+$/.test(text) && !/^HTTP \d{3}$/.test(text);

export interface DescribeOptions {
  /** The page's own closed list of server codes, checked first. */
  readonly codes?: Readonly<Record<string, string>>;
  /** Text for an error the page cannot explain. */
  readonly fallback?: string;
}

export function describeApiError(err: unknown, options: DescribeOptions = {}): string {
  const fallback = options.fallback ?? GENERIC_FALLBACK;

  if (err instanceof ApiClientError) {
    const fromPage = textFor(options.codes, err.code);
    if (fromPage !== undefined) return fromPage;
    const common = textFor(COMMON_CODES, err.code);
    if (common !== undefined) return common;
    return STATUS_TEXT(err.status) ?? fallback;
  }

  // The browser reports a request that never got an answer as a TypeError.
  if (err instanceof TypeError) return NETWORK_TEXT;

  if (err instanceof Error) {
    // A page may raise its own code as a plain Error (for example before a request is sent).
    const fromPage = textFor(options.codes, err.message);
    if (fromPage !== undefined) return fromPage;
    if (isPlainSentence(err.message)) return err.message;
  }

  return fallback;
}
