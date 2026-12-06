// Spec 21 §10 & §11.1 — `/login` page errors and `?next=` sanitizer (U).
//
// CONTRACT (QA, Sprint 3) for WP8:
// - `apps/web/src/lib/auth/next.ts`: `sanitizeNextPath(next: string | null | undefined, fallback = '/phone'): string`
// - `apps/web/src/app/login/page.tsx`: renders Email, Password, "Sign in" button, and `data-testid="login-error"`
//   with exact messages for 401, 429 (`Retry-After`), and 403 `account_disabled`.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pushMock = vi.fn();
let searchNext: string | null = null;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(searchNext ? `next=${encodeURIComponent(searchNext)}` : ''),
}));

beforeEach(() => {
  pushMock.mockReset();
  searchNext = null;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('3 ?next= sanitizer', () => {
  it('allows relative paths starting with `/` (not `//`) and preserves query strings; rejects open redirects', async () => {
    const { sanitizeNextPath } = await import('../src/lib/auth/next');
    expect(sanitizeNextPath('/phone')).toBe('/phone');
    expect(sanitizeNextPath('/phone?expires=60')).toBe('/phone?expires=60');
    expect(sanitizeNextPath('/calls/123?tab=a')).toBe('/calls/123?tab=a');

    for (const bad of [
      undefined,
      null,
      '',
      'phone',
      '//evil.example/phone',
      '///evil.example',
      '/\\evil.example',
      'https://evil.example/phone',
      'http://localhost:3000/phone',
      'javascript:alert(1)',
    ]) {
      expect(sanitizeNextPath(bad), String(bad)).toBe('/phone');
    }
  });

  // Security finding M1: the checks must run on the NORMALIZED path. Each of these normalizes (dot segments,
  // %2e, tab/newline stripping, backslash-as-slash, a later decode of %2f/%5c) to a protocol-relative `//evil.com`
  // or `/\evil.com`, or carries a control character / foreign scheme.
  it('M1: dot-segment, percent-encoded, backslash, whitespace and control-char bypasses all fall back to /phone', async () => {
    const { sanitizeNextPath } = await import('../src/lib/auth/next');
    const bypasses = [
      '/.//evil.com',
      '/..//evil.com',
      '/a/..//evil.com',
      '/%2e//evil.com',
      '/%2E//evil.com',
      '/%2e%2e//evil.com',
      '/%5cevil.com',
      '/%5Cevil.com',
      '/.%5cevil.com',
      '/%2fevil.com',
      '/%2F%2Fevil.com',
      '/./\\evil.com',
      '/\t/evil.com',
      '/\n/evil.com',
      '/\r\n/evil.com',
      '\t//evil.com',
      '/x\u0000y',
      '/x\u007fy',
      'JaVaScRiPt:alert(1)',
    ];
    for (const bad of bypasses) expect(sanitizeNextPath(bad), JSON.stringify(bad)).toBe('/phone');
    // The fallback argument is honoured.
    expect(sanitizeNextPath('/.//evil.com', '/home')).toBe('/home');
  });

  it('M1: normalizes harmless paths (dot segments resolved, hash dropped, query kept)', async () => {
    const { sanitizeNextPath } = await import('../src/lib/auth/next');
    expect(sanitizeNextPath('/a/../calls')).toBe('/calls');
    expect(sanitizeNextPath('/calls/123?tab=a#frag')).toBe('/calls/123?tab=a');
  });

  it('M1 property: for any input, the output is the fallback or a single-slash same-origin path with no backslash/control char', async () => {
    const { sanitizeNextPath } = await import('../src/lib/auth/next');
    const isSafe = (p: string) =>
      p.startsWith('/') &&
      !p.startsWith('//') &&
      !p.startsWith('/\\') &&
      !p.includes('\\') &&
      ![...p].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
    const FALLBACK = '/fallback-sentinel';
    // Seeded PRNG (mulberry32): deterministic, reproducible failures.
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    // Weighted toward the characters and tokens that matter for open redirects.
    const atoms = [
      '/',
      '/',
      '/',
      '\\',
      '.',
      '..',
      '%2e',
      '%2E',
      '%2f',
      '%2F',
      '%5c',
      '%5C',
      '%25',
      '%',
      '?',
      '#',
      ':',
      '@',
      '\t',
      '\n',
      '\r',
      '\u0000',
      '\u001f',
      '\u007f',
      ' ',
      'evil.com',
      'a',
      'calls',
      'javascript:',
      'http:',
      '//',
      'é',
      ' ',
      '／',
      '%00',
      '%0a',
      '%09',
      '&',
      '=',
    ];
    const gen = () => {
      const n = 1 + Math.floor(rand() * 10);
      let s = rand() < 0.85 ? '/' : '';
      for (let i = 0; i < n; i++) s += atoms[Math.floor(rand() * atoms.length)];
      return s;
    };
    const failures: string[] = [];
    for (let i = 0; i < 5_000; i++) {
      const input = gen();
      const out = sanitizeNextPath(input, FALLBACK);
      if (out !== FALLBACK && !isSafe(out)) failures.push(`${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
      // Idempotent: a sanitized path sanitizes to itself.
      if (out !== FALLBACK && sanitizeNextPath(out, FALLBACK) !== out) failures.push(`not idempotent: ${JSON.stringify(out)}`);
      if (failures.length > 10) break;
    }
    expect(failures).toEqual([]);
    // Positive control: the generator does produce accepted paths (the property is not vacuous).
    let accepted = 0;
    seed = 0x5eed1234;
    for (let i = 0; i < 2_000; i++) if (sanitizeNextPath(gen(), FALLBACK) !== FALLBACK) accepted++;
    expect(accepted).toBeGreaterThan(50);
  });
});

describe('3 /login page errors', () => {
  async function submitForm(status: number, body: unknown, headers: Record<string, string> = {}) {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })),
      ),
    );
    vi.resetModules();
    const { default: LoginPage } = await import('../src/app/login/page');
    render(<LoginPage />);
    fireEvent.change(screen.getByLabelText('Email', { exact: true }), { target: { value: 'devtest-1001@example.invalid' } });
    fireEvent.change(screen.getByLabelText('Password', { exact: true }), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  }

  it('401 shows the generic invalid credentials message', async () => {
    await submitForm(401, { error: 'invalid_credentials' });
    await waitFor(() => {
      expect(screen.getByTestId('login-error').textContent).toBe('Email or password is incorrect.');
    });
  });

  it('429 shows `Too many attempts. Try again in N minutes.` from Retry-After', async () => {
    await submitForm(429, { error: 'rate_limited' }, { 'retry-after': '180' });
    await waitFor(() => {
      expect(screen.getByTestId('login-error').textContent).toBe('Too many attempts. Try again in 3 minutes.');
    });
  });

  it('403 account_disabled shows the disabled account message', async () => {
    await submitForm(403, { error: 'account_disabled' });
    await waitFor(() => {
      expect(screen.getByTestId('login-error').textContent).toBe('This account is disabled. Contact your administrator.');
    });
  });
});
