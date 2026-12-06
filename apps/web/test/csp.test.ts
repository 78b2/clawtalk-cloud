// Spec 21 D29, §10 & §11.1 — CSP and security headers builder (U).
//
// CONTRACT (QA, Sprint 3) for WP8 (`apps/web/src/lib/security/csp.ts`):
// - Exports `buildCsp({ nonce, apiUrl, sipWssUrl, isDev })` and `buildSecurityHeaders({ nonce, apiUrl, sipWssUrl, isDev })`.
// - `script-src`: `'self' 'nonce-<n>' 'strict-dynamic'`, plus `'unsafe-eval'` ONLY when `isDev` is true. Never `'unsafe-inline'`.
// - HSTS (`Strict-Transport-Security`) ONLY when `!isDev`.
import { describe, expect, it } from 'vitest';
import { buildCsp, buildSecurityHeaders } from '../src/lib/security/csp';

describe('3 CSP & security headers (D29, L9)', () => {
  it('builds a strict nonce CSP without `unsafe-inline` in `script-src` and adds `unsafe-eval` only in dev', () => {
    const prodCsp = buildCsp({
      nonce: 'abc123nonceXYZ==',
      apiUrl: 'https://api.azidtalk.example',
      sipWssUrl: 'wss://sip.azidtalk.example:7443',
      isDev: false,
    });
    expect(prodCsp).toContain("default-src 'self'");
    expect(prodCsp).toContain("script-src 'self' 'nonce-abc123nonceXYZ==' 'strict-dynamic'");
    expect(prodCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(prodCsp).not.toMatch(/script-src[^;]*'unsafe-eval'/);
    expect(prodCsp).toContain("object-src 'none'");
    expect(prodCsp).toContain("base-uri 'none'");
    expect(prodCsp).toContain("frame-ancestors 'none'");
    expect(prodCsp).toContain("form-action 'self'");
    expect(prodCsp).toContain('https://api.azidtalk.example');
    expect(prodCsp).toContain('wss://api.azidtalk.example');
    expect(prodCsp).toContain('wss://sip.azidtalk.example:7443');
    expect(prodCsp).toContain("media-src 'self' blob:");

    const devCsp = buildCsp({
      nonce: 'abc123nonceXYZ==',
      apiUrl: 'http://localhost:4000',
      sipWssUrl: 'wss://localhost:7443',
      isDev: true,
    });
    expect(devCsp).toMatch(/script-src[^;]*'nonce-abc123nonceXYZ=='/);
    expect(devCsp).toMatch(/script-src[^;]*'strict-dynamic'/);
    expect(devCsp).toMatch(/script-src[^;]*'unsafe-eval'/);
    expect(devCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(devCsp).toContain('ws://localhost:4000');
  });

  it('sets every required security header and emits HSTS only in production', () => {
    const prod = buildSecurityHeaders({
      nonce: 'n1',
      apiUrl: 'https://api.azidtalk.example',
      sipWssUrl: 'wss://sip.azidtalk.example:7443',
      isDev: false,
    });
    expect(prod['Content-Security-Policy']).toContain("'nonce-n1'");
    expect(prod['X-Content-Type-Options']).toBe('nosniff');
    expect(prod['Referrer-Policy']).toBe('no-referrer');
    expect(prod['Permissions-Policy']).toBe('microphone=(self), camera=(), geolocation=()');
    expect(prod['X-Frame-Options']).toBe('DENY');
    expect(prod['Cross-Origin-Opener-Policy']).toBe('same-origin');
    expect(prod['Strict-Transport-Security']).toBeDefined();

    const dev = buildSecurityHeaders({
      nonce: 'n2',
      apiUrl: 'http://localhost:4000',
      sipWssUrl: 'wss://localhost:7443',
      isDev: true,
    });
    expect(dev['Strict-Transport-Security']).toBeUndefined();
  });
});
