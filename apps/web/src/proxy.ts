import { NextResponse, type NextRequest } from 'next/server';
import { buildSecurityHeaders } from './lib/security/csp';

/**
 * Per-request CSP nonce (spec 21 D29; Next 16 renamed middleware to proxy). The CSP goes on the request too, so
 * Next's renderer reads the nonce from it and puts it on every script it emits, and on the response with the rest
 * of the security headers. `'unsafe-eval'` only under `next dev` (React's dev tooling needs it); HSTS only in
 * production.
 */
export function proxy(request: NextRequest): NextResponse {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const nonce = btoa(String.fromCharCode(...bytes));

  const headers = buildSecurityHeaders({
    nonce,
    apiUrl: process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000',
    sipWssUrl: process.env.SIP_WSS_URL || 'wss://localhost:7443',
    isDev: process.env.NODE_ENV !== 'production',
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', headers['Content-Security-Policy']!);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  for (const [k, v] of Object.entries(headers)) response.headers.set(k, v);
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
