export interface SecurityHeadersInput {
  nonce: string;
  apiUrl: string;
  sipWssUrl: string;
  isDev: boolean;
}

function toHttpOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url.replace(/\/+$/, '');
  }
}

function toWsOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    const proto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:';
    return `${proto}//${parsed.host}`;
  } catch {
    return url.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:').replace(/\/+$/, '');
  }
}

/**
 * Builds the strict nonce CSP (spec 21 D29, L9):
 * `'strict-dynamic'`, no `'unsafe-inline'` in `script-src`, `'unsafe-eval'` only in dev.
 */
export function buildCsp({ nonce, apiUrl, sipWssUrl, isDev }: SecurityHeadersInput): string {
  const apiHttp = toHttpOrigin(apiUrl);
  const apiWs = toWsOrigin(apiUrl);
  const sipWss = toWsOrigin(sipWssUrl);
  const scriptSrc = [`'self'`, `'nonce-${nonce}'`, `'strict-dynamic'`, ...(isDev ? [`'unsafe-eval'`] : [])].join(' ');
  const devToolsApis =
    isDev && process.env.NEXT_PUBLIC_AZID_DEV_TOOLS === '1'
      ? ['http://localhost:4001', 'http://localhost:4002', 'http://localhost:4003']
      : [];
  const connectSrc = [`'self'`, apiHttp, apiWs, sipWss, ...devToolsApis].join(' ');

  return [
    `default-src 'self'`,
    `script-src ${scriptSrc}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data:`,
    `font-src 'self'`,
    `media-src 'self' blob:`,
    `connect-src ${connectSrc}`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `frame-ancestors 'none'`,
    `form-action 'self'`,
  ].join('; ');
}

/**
 * Builds the full security response headers map, emitting HSTS only when `!isDev`.
 */
export function buildSecurityHeaders(input: SecurityHeadersInput): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Security-Policy': buildCsp(input),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
  };
  if (!input.isDev) {
    headers['Strict-Transport-Security'] = 'max-age=63072000; includeSubDomains';
  }
  return headers;
}
