// Spec 20 §10.2 env (U) — Sprint 2 additions to the API env schema (§5).
import { describe, expect, it } from 'vitest';
import { envSchema } from '../../src/config/env.schema.js';

const KAM_SECRET = 'kamailio-secret-value-that-must-never-leak-0001';
const TURN_SECRET = 'turn-secret-value-that-must-never-leak-00000002';
const REDIS_PW = 'redis-password-that-must-never-leak-0003';

const valid = (): Record<string, string> => ({
  NODE_ENV: 'development',
  PORT: '4000',
  DATABASE_URL: 'postgresql://azid_app:pw@127.0.0.1:5432/azidtalk',
  JWT_SECRET: 'j'.repeat(40),
  JWT_ISSUER: 'azidtalk-api',
  JWT_AUDIENCE: 'azidtalk-web',
  WEB_ORIGIN: 'http://localhost:3000',
  KAMAILIO_AUTH_SECRET: KAM_SECRET,
  TURN_AUTH_SECRET: TURN_SECRET,
  SIP_DOMAIN: 'azidtalk.local',
  SIP_WSS_URL: 'wss://localhost:7443',
  TURN_URLS: 'turn:127.0.0.1:3478?transport=udp,turn:127.0.0.1:3478?transport=tcp,turns:localhost:5349?transport=tcp',
  SIP_CREDENTIAL_TTL_SECONDS: '43200',
  REDIS_URL: `redis://azid_api:${REDIS_PW}@127.0.0.1:6379`,
  DEV_CREDENTIALS_ENABLED: 'true',
});

// Spec 21 §5: production also requires FS_ESL_NODES (+ FS_ESL_PASSWORD), so the valid production baseline sets them.
const prod = (): Record<string, string> => ({
  ...valid(),
  NODE_ENV: 'production',
  FS_RECORDINGS_DIR: '/var/lib/azidtalk/recordings',
  WEB_ORIGIN: 'https://app.azidtalk.example',
  FS_ESL_NODES: '10.0.10.11:8021',
  FS_ESL_PASSWORD: 'e'.repeat(40),
});

const failedKeys = (input: Record<string, unknown>): string[] => {
  const res = envSchema.safeParse(input);
  expect(res.success, `expected failure for ${JSON.stringify(Object.keys(input))}`).toBe(false);
  return res.success ? [] : res.error.issues.map((i) => String(i.path[0]));
};

describe('2 env.schema (Sprint 2 keys)', () => {
  it('a valid Sprint 2 env parses (control), with typed values', () => {
    const res = envSchema.safeParse(valid());
    expect(res.success, res.success ? '' : JSON.stringify(res.error.issues)).toBe(true);
    if (!res.success) return;
    const data = res.data as Record<string, unknown>;
    expect(data['SIP_CREDENTIAL_TTL_SECONDS']).toBe(43200);
    expect(data['DEV_CREDENTIALS_ENABLED']).toBe('true');
    expect(data['KAMAILIO_AUTH_SECRET']).toBe(KAM_SECRET);
    expect(data['TURN_URLS']).toBeDefined();
  });

  it('`DEV_CREDENTIALS_ENABLED` defaults to `false` and only accepts `true`/`false`', () => {
    const env = valid();
    delete env['DEV_CREDENTIALS_ENABLED'];
    const res = envSchema.safeParse(env);
    expect(res.success).toBe(true);
    if (res.success) expect((res.data as Record<string, unknown>)['DEV_CREDENTIALS_ENABLED']).toBe('false');
    for (const bad of ['1', 'yes', 'TRUE', '']) {
      expect(failedKeys({ ...valid(), DEV_CREDENTIALS_ENABLED: bad }), bad).toContain('DEV_CREDENTIALS_ENABLED');
    }
  });

  it('`DEV_CREDENTIALS_ENABLED=true` with production is an error naming the key', () => {
    expect(failedKeys({ ...prod(), DEV_CREDENTIALS_ENABLED: 'true' })).toContain('DEV_CREDENTIALS_ENABLED');
    // Control: production with the issuer off is valid.
    const ok = envSchema.safeParse({ ...prod(), DEV_CREDENTIALS_ENABLED: 'false' });
    expect(ok.success, ok.success ? '' : JSON.stringify(ok.error.issues)).toBe(true);
  });

  it('a short `KAMAILIO_AUTH_SECRET` is an error', () => {
    expect(failedKeys({ ...valid(), KAMAILIO_AUTH_SECRET: 'x'.repeat(31) })).toContain('KAMAILIO_AUTH_SECRET');
    expect(failedKeys({ ...valid(), TURN_AUTH_SECRET: 'x'.repeat(31) })).toContain('TURN_AUTH_SECRET');
    expect(envSchema.safeParse({ ...valid(), KAMAILIO_AUTH_SECRET: 'x'.repeat(32), TURN_AUTH_SECRET: 'y'.repeat(32) }).success).toBe(true);
  });

  it('`SIP_WSS_URL` with `ws://` is an error', () => {
    expect(failedKeys({ ...valid(), SIP_WSS_URL: 'ws://localhost:7443' })).toContain('SIP_WSS_URL');
    expect(failedKeys({ ...valid(), SIP_WSS_URL: 'https://localhost:7443' })).toContain('SIP_WSS_URL');
    expect(failedKeys({ ...valid(), SIP_WSS_URL: 'not a url' })).toContain('SIP_WSS_URL');
  });

  it('a bad `TURN_URLS` entry is an error', () => {
    for (const bad of [
      'turn:127.0.0.1:3478,stun:127.0.0.1:3478',
      'http://127.0.0.1:3478',
      'turn:127.0.0.1:3478,,turns:localhost:5349',
      '',
    ]) {
      expect(failedKeys({ ...valid(), TURN_URLS: bad }), JSON.stringify(bad)).toContain('TURN_URLS');
    }
    expect(envSchema.safeParse({ ...valid(), TURN_URLS: 'turns:localhost:5349?transport=tcp' }).success).toBe(true);
  });

  it('`SIP_DOMAIN`, `SIP_CREDENTIAL_TTL_SECONDS` and `REDIS_URL` follow the §5 rules', () => {
    for (const bad of ['not a host', 'sip:azidtalk.local', 'azid talk.local', '']) {
      expect(failedKeys({ ...valid(), SIP_DOMAIN: bad }), bad).toContain('SIP_DOMAIN');
    }
    for (const bad of ['59', '86401', '600.5', 'abc', '-60']) {
      expect(failedKeys({ ...valid(), SIP_CREDENTIAL_TTL_SECONDS: bad }), bad).toContain('SIP_CREDENTIAL_TTL_SECONDS');
    }
    for (const ok of ['60', '86400']) expect(envSchema.safeParse({ ...valid(), SIP_CREDENTIAL_TTL_SECONDS: ok }).success, ok).toBe(true);
    for (const bad of ['http://127.0.0.1:6379', 'redis-host:6379', '']) {
      expect(failedKeys({ ...valid(), REDIS_URL: bad }), bad).toContain('REDIS_URL');
    }
    expect(envSchema.safeParse({ ...valid(), REDIS_URL: 'rediss://azid_api:pw@redis.example:6380' }).success).toBe(true);
  });

  it('no error message contains a value', () => {
    const input = {
      ...prod(),
      DEV_CREDENTIALS_ENABLED: 'true',
      KAMAILIO_AUTH_SECRET: 'short-kam-secret-leak-me',
      TURN_AUTH_SECRET: 'short-turn-secret-leak',
      SIP_WSS_URL: `ws://${REDIS_PW}.example`,
      TURN_URLS: `stun:${TURN_SECRET}`,
      REDIS_URL: `http://azid_api:${REDIS_PW}@127.0.0.1:6379`,
    };
    const res = envSchema.safeParse(input);
    expect(res.success).toBe(false);
    if (res.success) return;
    let thrown = '';
    try {
      envSchema.parse(input);
    } catch (e) {
      thrown = `${(e as Error).message} ${String(e)}`;
    }
    const rendered = [res.error.message, String(res.error), JSON.stringify(res.error.issues), JSON.stringify(res.error), thrown];
    for (const text of rendered) {
      for (const secret of ['short-kam-secret-leak-me', 'short-turn-secret-leak', REDIS_PW, TURN_SECRET])
        expect(text).not.toContain(secret);
    }
    expect(res.error.issues.map((i) => String(i.path[0]))).toEqual(
      // (The cross-field production rule may be skipped while field errors exist, so it's not required here.)
      expect.arrayContaining(['KAMAILIO_AUTH_SECRET', 'TURN_AUTH_SECRET', 'SIP_WSS_URL', 'TURN_URLS', 'REDIS_URL']),
    );
  });
});
