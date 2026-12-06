/**
 * Sanitizes post-login `?next=` redirect targets to same-origin relative paths (spec 21 §10).
 *
 * Order matters (Sprint 3 security finding M1): the input is normalized FIRST (WHATWG URL parsing against a fixed
 * dummy origin resolves `.`/`..`/`%2e` segments and strips tab/newline), and the checks run on the NORMALIZED result.
 * Checking the raw string let `/.//evil.com`, `/..//evil.com`, `/a/..//evil.com` and `/%2e//evil.com` through,
 * because they all normalize to the protocol-relative `//evil.com`.
 *
 * Returns only `pathname + search` (no hash), or `fallback`.
 */
const DUMMY_ORIGIN = 'http://next-path.invalid';

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** A path that starts with exactly one `/`, with no backslash and no control character. */
function isSingleSlashPath(s: string): boolean {
  if (!s.startsWith('/')) return false;
  if (s.startsWith('//') || s.startsWith('/\\')) return false;
  if (s.includes('\\')) return false;
  if (hasControlChar(s)) return false;
  return true;
}

export function sanitizeNextPath(next: string | null | undefined, fallback = '/phone'): string {
  if (typeof next !== 'string' || next.length === 0) return fallback;
  // Cheap raw rejects. These only ever reject; acceptance is decided on the normalized value below.
  // (The URL parser silently strips tab/newline and turns `\` into `/`, so these must be rejected before parsing.)
  if (!next.startsWith('/') || next.includes('\\') || hasControlChar(next)) return fallback;

  let parsed: URL;
  try {
    parsed = new URL(next, DUMMY_ORIGIN);
  } catch {
    return fallback;
  }
  if (parsed.origin !== DUMMY_ORIGIN) return fallback;

  const { pathname, search } = parsed;
  if (!isSingleSlashPath(pathname)) return fallback;

  // Percent-encoded variants: `%2f`/`%5c` right after the leading slash, or a `%5c` anywhere in the path, would turn
  // into `//` or `\` if any later layer decodes the path. Check the decoded path too.
  if (/%5c/i.test(pathname)) return fallback;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return fallback;
  }
  if (!isSingleSlashPath(decoded)) return fallback;

  const result = `${pathname}${search}`;
  if (!isSingleSlashPath(result)) return fallback;
  return result;
}
