// Spec 21 D11, D23 & §11.1 `isAllowedOrigin` (U).
//
// CONTRACT (QA, Sprint 3) for WP2 (`apps/api/src/common/http/origin.ts`):
// - Exports `isAllowedOrigin(origin: string | undefined, allowedOrigin: string): boolean`.
// - Exact origin match only (normalizes `allowedOrigin` via `new URL(allowedOrigin).origin`).
import { describe, expect, it } from 'vitest';
import { isAllowedOrigin } from '../../src/common/http/origin.js';

describe('3 isAllowedOrigin (D11, D23)', () => {
  it('accepts only an exact origin match and rejects trailing slash, case, port, `null`, and missing', () => {
    const allowed = 'http://localhost:3000';
    expect(isAllowedOrigin('http://localhost:3000', allowed)).toBe(true);
    expect(isAllowedOrigin('https://app.azidtalk.example', 'https://app.azidtalk.example/')).toBe(true);

    for (const bad of [
      undefined,
      '',
      'null',
      'http://localhost:3000/',
      'HTTP://localhost:3000',
      'http://Localhost:3000',
      'http://localhost:3001',
      'http://localhost',
      'https://localhost:3000',
      'http://localhost:3000.evil.example',
      'http://evil.example',
    ]) {
      expect(isAllowedOrigin(bad, allowed), String(bad)).toBe(false);
    }
  });
});
