/**
 * Exact-match Origin check (spec 21 D11, D23). Rejects missing origins, `'null'`, trailing slashes,
 * scheme/host/port differences, and case variations against the normalized configured `allowedOrigin`.
 */
export function isAllowedOrigin(origin: string | undefined, allowedOrigin: string): boolean {
  if (typeof origin !== 'string' || origin === '' || origin === 'null') {
    return false;
  }
  const normalizedAllowed = new URL(allowedOrigin).origin;
  return origin === normalizedAllowed;
}
