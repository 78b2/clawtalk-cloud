// Spec 19 §8 1.4 env.schema.test.ts (U)
import { describe, expect, it } from 'vitest';
import { envSchema } from '../../src/config/env.schema.js';

const SECRET = 'super-secret-jwt-value-that-is-long-enough-XYZ';
const DB_PASSWORD = 'hunter2-db-password-do-not-leak';

const valid = (): Record<string, string> => ({
  NODE_ENV: 'test',
  PORT: '4000',
  DATABASE_URL: `postgresql://azid_app:${DB_PASSWORD}@127.0.0.1:5432/azidtalk`,
  JWT_SECRET: SECRET,
  JWT_ISSUER: 'azidtalk-api',
  JWT_AUDIENCE: 'azidtalk-web',
  WEB_ORIGIN: 'http://localhost:3000',
  // Spec 20 §5 (valid values; the Sprint 2 rules are tested in env.schema.sprint2.test.ts).
  KAMAILIO_AUTH_SECRET: 'k'.repeat(40),
  TURN_AUTH_SECRET: 't'.repeat(40),
  SIP_DOMAIN: 'azidtalk.local',
  SIP_WSS_URL: 'wss://localhost:7443',
  TURN_URLS: 'turn:127.0.0.1:3478?transport=udp,turns:localhost:5349?transport=tcp',
  SIP_CREDENTIAL_TTL_SECONDS: '43200',
  REDIS_URL: 'redis://azid_api:pw@127.0.0.1:6379',
});

/** Spec 21 §5: a valid production env also needs the ESL bridge configured (empty FS_ESL_NODES is rejected there). */
const PROD_ESL = { FS_RECORDINGS_DIR: '/var/lib/azidtalk/recordings', FS_ESL_NODES: '10.0.10.11:8021', FS_ESL_PASSWORD: 'e'.repeat(40) } as const;

const without = (key: string) => {
  const env = valid();
  delete env[key];
  return env;
};

const failedKeys = (input: Record<string, unknown>): string[] => {
  const res = envSchema.safeParse(input);
  expect(res.success, `expected failure for ${JSON.stringify(Object.keys(input))}`).toBe(false);
  return res.success ? [] : res.error.issues.map((i) => String(i.path[0]));
};

describe('1.4 env.schema', () => {
  it('a valid env parses', () => {
    const res = envSchema.safeParse({ ...valid(), SOME_UNKNOWN_KEY: 'ignored', PATH: '/usr/bin' });
    expect(res.success, res.success ? '' : JSON.stringify(res.error.issues)).toBe(true);
    if (!res.success) return;
    expect(res.data.NODE_ENV).toBe('test');
    expect(res.data.DATABASE_URL).toBe(valid().DATABASE_URL);
    expect(res.data.JWT_ISSUER).toBe('azidtalk-api');
    expect(res.data.JWT_AUDIENCE).toBe('azidtalk-web');
    for (const env of ['development', 'test']) {
      expect(envSchema.safeParse({ ...valid(), NODE_ENV: env }).success, env).toBe(true);
    }
    // Production requires an https origin (L7), so its valid variant uses one.
    expect(
      envSchema.safeParse({ ...valid(), ...PROD_ESL, NODE_ENV: 'production', WEB_ORIGIN: 'https://app.azidtalk.example' }).success,
    ).toBe(true);
    expect(failedKeys({ ...valid(), NODE_ENV: 'staging' })).toContain('NODE_ENV');
    expect(failedKeys({ ...valid(), JWT_ISSUER: '' })).toContain('JWT_ISSUER');
    expect(failedKeys({ ...valid(), JWT_AUDIENCE: '' })).toContain('JWT_AUDIENCE');
  });

  it('`PORT` defaults to 4000 and is coerced', () => {
    const def = envSchema.parse(without('PORT'));
    expect(def.PORT).toBe(4000);
    const coerced = envSchema.parse({ ...valid(), PORT: '8080' });
    expect(coerced.PORT).toBe(8080);
    expect(typeof coerced.PORT).toBe('number');
    expect(envSchema.parse({ ...valid(), PORT: '1' }).PORT).toBe(1);
    expect(envSchema.parse({ ...valid(), PORT: '65535' }).PORT).toBe(65535);
    for (const bad of ['0', '65536', '-1', '80.5', 'abc']) {
      expect(failedKeys({ ...valid(), PORT: bad }), `PORT=${bad}`).toContain('PORT');
    }
  });

  it('a missing `DATABASE_URL` fails, naming the key', () => {
    expect(failedKeys(without('DATABASE_URL'))).toContain('DATABASE_URL');
    // …and it must be a postgres URL.
    expect(failedKeys({ ...valid(), DATABASE_URL: 'not a url' })).toContain('DATABASE_URL');
    expect(failedKeys({ ...valid(), DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/db' })).toContain('DATABASE_URL');
    expect(envSchema.safeParse({ ...valid(), DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db' }).success).toBe(true);
  });

  it('a `JWT_SECRET` shorter than 32 characters is rejected', () => {
    expect(failedKeys({ ...valid(), JWT_SECRET: 'x'.repeat(31) })).toContain('JWT_SECRET');
    expect(failedKeys(without('JWT_SECRET'))).toContain('JWT_SECRET');
    expect(envSchema.safeParse({ ...valid(), JWT_SECRET: 'x'.repeat(32) }).success).toBe(true);
  });

  it('`WEB_ORIGIN` must be a URL', () => {
    expect(failedKeys({ ...valid(), WEB_ORIGIN: 'localhost 3000' })).toContain('WEB_ORIGIN');
    expect(failedKeys(without('WEB_ORIGIN'))).toContain('WEB_ORIGIN');
    expect(envSchema.safeParse({ ...valid(), WEB_ORIGIN: 'https://app.azidtalk.example' }).success).toBe(true);
  });

  it('L7: `WEB_ORIGIN` must be http(s) with a real origin (`file:`, `null`, opaque schemes rejected)', () => {
    for (const bad of [
      'file:///C:/app/index.html',
      'file://localhost/etc/passwd',
      'null',
      'javascript:alert(1)',
      'data:text/html,x',
      'ftp://example.com',
    ]) {
      expect(failedKeys({ ...valid(), WEB_ORIGIN: bad }), `WEB_ORIGIN=${bad}`).toContain('WEB_ORIGIN');
    }
    expect(envSchema.safeParse({ ...valid(), WEB_ORIGIN: 'http://localhost:3000' }).success).toBe(true);
  });

  it('L7: production requires an `https` `WEB_ORIGIN`', () => {
    const prod = { ...valid(), ...PROD_ESL, NODE_ENV: 'production' };
    expect(failedKeys({ ...prod, WEB_ORIGIN: 'http://app.azidtalk.example' })).toContain('WEB_ORIGIN');
    expect(failedKeys({ ...prod, WEB_ORIGIN: 'http://localhost:3000' })).toContain('WEB_ORIGIN');
    expect(failedKeys({ ...prod, WEB_ORIGIN: 'null' })).toContain('WEB_ORIGIN');
    expect(envSchema.safeParse({ ...prod, WEB_ORIGIN: 'https://app.azidtalk.example' }).success).toBe(true);
    // Non-production may use plain http (local dev).
    expect(envSchema.safeParse({ ...valid(), NODE_ENV: 'development', WEB_ORIGIN: 'http://localhost:3000' }).success).toBe(true);
  });

  it('the error message never contains a secret value', () => {
    const shortSecret = 'leaky-secret-31-chars-long-0000';
    const badDbUrl = `mysql://azid_app:${DB_PASSWORD}@127.0.0.1/x`;
    const input = { ...valid(), JWT_SECRET: shortSecret, DATABASE_URL: badDbUrl, WEB_ORIGIN: `nope-${DB_PASSWORD}` };
    const res = envSchema.safeParse(input);
    expect(res.success).toBe(false);
    if (res.success) return;
    const rendered = [res.error.message, String(res.error), JSON.stringify(res.error.issues), JSON.stringify(res.error)];
    let thrown = '';
    try {
      envSchema.parse(input);
    } catch (e) {
      thrown = `${(e as Error).message} ${String(e)}`;
    }
    rendered.push(thrown);
    for (const text of rendered) {
      expect(text).not.toContain(shortSecret);
      expect(text).not.toContain(DB_PASSWORD);
    }
    // The keys themselves are reported.
    const keys = res.error.issues.map((i) => String(i.path[0]));
    expect(keys).toEqual(expect.arrayContaining(['JWT_SECRET', 'DATABASE_URL', 'WEB_ORIGIN']));
  });
});
