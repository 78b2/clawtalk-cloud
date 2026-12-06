// Integration-test gating + shared test env. Test infrastructure only.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { describe, it } from 'vitest';

/** apps/api/test/helpers -> repo root */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
export const apiRoot = path.join(repoRoot, 'apps', 'api');

// Pick up TEST_DATABASE_* from the repo-root .env (written by `pnpm env:init`) when not already exported.
// Only these two keys are copied, so nothing else from .env leaks into the tests.
const rootEnvFile = path.join(repoRoot, '.env');
if (existsSync(rootEnvFile)) {
  const parsed = parseEnv(readFileSync(rootEnvFile, 'utf8'));
  // Sprint 2: the Redis URL/passwords (ACL + revocation tests talk to the dev-published 127.0.0.1:6379).
  for (const key of [
    'TEST_DATABASE_URL',
    'TEST_DATABASE_MIGRATE_URL',
    'REDIS_URL',
    'REDIS_API_PASSWORD',
    'REDIS_KAMAILIO_PASSWORD',
    // Sprint 3: the live ESL tests (stack project) and the seed test (fixture logins).
    'FS_ESL_PASSWORD',
    'DEV_FIXTURE_PASSWORD',
  ] as const) {
    if (!process.env[key] && parsed[key]) process.env[key] = parsed[key];
  }
}

export const REDIS_URL = process.env.REDIS_URL ?? '';
export const REDIS_API_PASSWORD = process.env.REDIS_API_PASSWORD ?? '';
export const REDIS_KAMAILIO_PASSWORD = process.env.REDIS_KAMAILIO_PASSWORD ?? '';
export const hasRedis = REDIS_URL !== '' && REDIS_API_PASSWORD !== '' && REDIS_KAMAILIO_PASSWORD !== '';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? '';
export const TEST_DATABASE_MIGRATE_URL = process.env.TEST_DATABASE_MIGRATE_URL ?? '';
export const hasTestDb = TEST_DATABASE_URL !== '' && TEST_DATABASE_MIGRATE_URL !== '';

/**
 * `describe` for suites that need Postgres (`azidtalk_test`).
 * - TEST_DATABASE_URL + TEST_DATABASE_MIGRATE_URL set -> runs
 * - unset locally -> skipped with a clear message
 * - unset in CI   -> FAILS (integration tests must never silently skip in CI)
 */
export function describeDb(name: string, fn: () => void): void {
  if (hasTestDb) {
    describe(name, fn);
    return;
  }
  const msg =
    'TEST_DATABASE_URL / TEST_DATABASE_MIGRATE_URL are not set. Run `pnpm env:init`, `pnpm infra:up` and ' +
    '`prisma migrate deploy` against azidtalk_test, then re-run.';
  if (process.env.CI) {
    describe(name, () => {
      it('requires TEST_DATABASE_URL in CI', () => {
        throw new Error(`${msg} Integration tests must not be skipped in CI.`);
      });
    });
    return;
  }
  console.warn(`[int] SKIP "${name}" — ${msg}`);
  describe.skip(name, fn);
}

/**
 * `describe` for suites that need the dev Redis (127.0.0.1:6379 + the ACL passwords from the repo-root .env).
 * Same policy as {@link describeDb}: skipped with a message locally, FAILS in CI.
 */
export function describeRedis(name: string, fn: () => void): void {
  if (hasRedis && hasTestDb) {
    describe(name, fn);
    return;
  }
  const msg =
    'REDIS_URL / REDIS_API_PASSWORD / REDIS_KAMAILIO_PASSWORD (and TEST_DATABASE_*) are not set. Run ' +
    '`pnpm env:init --add-missing` and `pnpm infra:up` (dev overlay publishes 127.0.0.1:6379), then re-run.';
  if (process.env.CI) {
    describe(name, () => {
      it('requires Redis in CI', () => {
        throw new Error(`${msg} Integration tests must not be skipped in CI.`);
      });
    });
    return;
  }
  console.warn(`[int] SKIP "${name}" — ${msg}`);
  describe.skip(name, fn);
}

export const TEST_JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef-0123';
export const TEST_JWT_ISSUER = 'azidtalk-api';
export const TEST_JWT_AUDIENCE = 'azidtalk-web';
export const TEST_WEB_ORIGIN = 'http://localhost:3000';

/** Sprint 2 (spec 20 §5) test values. Secrets are test-only constants, never the dev .env ones. */
export const TEST_KAMAILIO_AUTH_SECRET = 'test-only-kamailio-auth-secret-0123456789abcdef';
export const TEST_TURN_AUTH_SECRET = 'test-only-turn-auth-secret-fedcba9876543210-xyz';
export const TEST_SIP_DOMAIN = 'azidtalk.local';
export const TEST_SIP_WSS_URL = 'wss://localhost:7443';
export const TEST_TURN_URLS = 'turn:127.0.0.1:3478?transport=udp,turn:127.0.0.1:3478?transport=tcp,turns:localhost:5349?transport=tcp';
/**
 * Spec 21 D5: SIP and TURN TTLs are independent settings; since M3 (spike S7) both default to 1 h, and the test env
 * mirrors that. Two equal TTLs cannot show which setting a credential used, so tests that prove independence
 * override TURN with {@link TEST_TURN_TTL_DISTINCT_SECONDS}.
 */
export const TEST_SIP_TTL_SECONDS = '3600';
export const TEST_TURN_TTL_SECONDS = '3600';
/** A TURN TTL different from the SIP TTL, for the independence checks (dev-issuer, telephony-credentials). */
export const TEST_TURN_TTL_DISTINCT_SECONDS = '7200';
/** Spec 21 §5: >= 32 characters; the fake ESL server in test/helpers/fake-esl.ts checks it. Test-only constant. */
export const TEST_FS_ESL_PASSWORD = 'test-only-esl-password-0123456789abcdef';
/** Plaintext password of every user seeded by test/helpers/auth-fixtures.ts (hashed there with argon2id). */
export const TEST_USER_PASSWORD = 'correct horse battery staple 3';

/** A complete, valid API env pointing at the test DB as `azid_app`. Dev credentials are OFF unless overridden. */
export function apiTestEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const base: Record<string, string | undefined> = {
    NODE_ENV: 'test',
    PORT: '4000',
    DATABASE_URL: TEST_DATABASE_URL,
    JWT_SECRET: TEST_JWT_SECRET,
    JWT_ISSUER: TEST_JWT_ISSUER,
    JWT_AUDIENCE: TEST_JWT_AUDIENCE,
    WEB_ORIGIN: TEST_WEB_ORIGIN,
    KAMAILIO_AUTH_SECRET: TEST_KAMAILIO_AUTH_SECRET,
    TURN_AUTH_SECRET: TEST_TURN_AUTH_SECRET,
    SIP_DOMAIN: TEST_SIP_DOMAIN,
    SIP_WSS_URL: TEST_SIP_WSS_URL,
    TURN_URLS: TEST_TURN_URLS,
    SIP_CREDENTIAL_TTL_SECONDS: TEST_SIP_TTL_SECONDS,
    TURN_CREDENTIAL_TTL_SECONDS: TEST_TURN_TTL_SECONDS,
    // ESL bridge off unless a test points it at a fake server (empty is allowed outside production).
    FS_ESL_NODES: '',
    AUTH_COOKIE_SECURE: 'true',
    TRUST_PROXY_HOPS: '0',
    REDIS_URL: REDIS_URL || 'redis://azid_api:unset@127.0.0.1:6379',
    DEV_CREDENTIALS_ENABLED: 'false',
    ...overrides,
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) out[k] = v;
  return out;
}

/** Sets process.env for in-process Nest tests (ConfigModule.forRoot validates process.env at import time). */
export function applyApiTestEnv(overrides: Record<string, string | undefined> = {}): void {
  for (const [k, v] of Object.entries(apiTestEnv(overrides))) process.env[k] = v;
}
