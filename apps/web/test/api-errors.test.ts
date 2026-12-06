import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/lib/api/client';
import { describeApiError, GENERIC_FALLBACK } from '../src/lib/api/errors';

describe('describeApiError', () => {
  it('uses the page-specific text for a code the page knows', () => {
    const err = new ApiClientError('flow_in_use', 409, 'flow_in_use');
    expect(describeApiError(err, { codes: { flow_in_use: 'A phone number still uses this call flow.' } })).toBe(
      'A phone number still uses this call flow.',
    );
  });

  it('uses the shared text for a common code the page does not know', () => {
    expect(describeApiError(new ApiClientError('forbidden', 403, 'forbidden'))).toBe('You do not have permission for this action.');
    expect(describeApiError(new ApiClientError('not_found', 404, 'not_found'))).toBe('That item was not found. It may have been removed.');
  });

  it('describes the HTTP status when the code is not known', () => {
    expect(describeApiError(new ApiClientError('HTTP 401', 401, null))).toBe('Your session has ended. Sign in again.');
    expect(describeApiError(new ApiClientError('HTTP 403', 403, null))).toBe('You do not have permission for this action.');
    expect(describeApiError(new ApiClientError('HTTP 409', 409, null))).toBe('That conflicts with the current state. Refresh the page and try again.');
    expect(describeApiError(new ApiClientError('HTTP 429', 429, null))).toBe('Too many requests. Wait a moment and try again.');
    expect(describeApiError(new ApiClientError('HTTP 400', 400, null))).toBe('Some of the values are not valid.');
    expect(describeApiError(new ApiClientError('HTTP 503', 503, null))).toBe('The server had a problem. Try again shortly.');
  });

  it('never shows raw JSON or a bare code', () => {
    const raw = new ApiClientError('{"statusCode":500,"message":"Internal"}', 500, null);
    const shown = describeApiError(raw);
    expect(shown).toBe('The server had a problem. Try again shortly.');
    expect(shown).not.toMatch(/[{}"]/);
    expect(describeApiError(new Error('some_unknown_code'))).toBe(GENERIC_FALLBACK);
  });

  it('maps a page code that arrives as a plain Error message', () => {
    expect(describeApiError(new Error('payload_too_large'), { codes: { payload_too_large: 'The file is larger than 2 MB.' } })).toBe(
      'The file is larger than 2 MB.',
    );
  });

  it('says a network failure is a connection problem', () => {
    expect(describeApiError(new TypeError('Failed to fetch'))).toBe('Cannot reach the server. Check your connection and try again.');
  });

  it('keeps a plain sentence from the server, and falls back for anything else', () => {
    expect(describeApiError(new Error('Only one campaign can run at a time.'))).toBe('Only one campaign can run at a time.');
    expect(describeApiError(new Error('{"x":1}'))).toBe(GENERIC_FALLBACK);
    expect(describeApiError('boom')).toBe(GENERIC_FALLBACK);
    expect(describeApiError(undefined, { fallback: 'Could not load the list.' })).toBe('Could not load the list.');
  });
});
