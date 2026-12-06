// Spec 21 §5 & §11.1 — Sprint 3 env schema rules (U).
import { describe, expect, it } from 'vitest';
import { envSchema, parseEslNodes } from '../../src/config/env.schema.js';

const ESL_PW = 'esl-secret-value-that-must-not-leak-00001';

const validDev = (): Record<string, string> => ({
  NODE_ENV: 'development',
  PORT: '4000',
  DATABASE_URL: 'postgresql://azid_app:pw@127.0.0.1:5432/azidtalk',
  JWT_SECRET: 'j'.repeat(40),
  JWT_ISSUER: 'azidtalk-api',
  JWT_AUDIENCE: 'azidtalk-web',
  WEB_ORIGIN: 'http://localhost:3000',
  KAMAILIO_AUTH_SECRET: 'k'.repeat(40),
  TURN_AUTH_SECRET: 't'.repeat(40),
  SIP_DOMAIN: 'azidtalk.local',
  SIP_WSS_URL: 'wss://localhost:7443',
  TURN_URLS: 'turn:127.0.0.1:3478?transport=udp',
  SIP_CREDENTIAL_TTL_SECONDS: '3600',
  REDIS_URL: 'redis://azid_api:pw@127.0.0.1:6379',
});

const validProd = (): Record<string, string> => ({
  ...validDev(),
  NODE_ENV: 'production',
  FS_RECORDINGS_DIR: '/var/lib/azidtalk/recordings',
  WEB_ORIGIN: 'https://app.azidtalk.example',
  FS_ESL_NODES: '10.0.10.11:8021',
  FS_ESL_PASSWORD: ESL_PW,
  AUTH_COOKIE_SECURE: 'true',
});

const failedKeys = (input: Record<string, unknown>): string[] => {
  const res = envSchema.safeParse(input);
  expect(res.success, `expected failure for ${JSON.stringify(Object.keys(input))}`).toBe(false);
  return res.success ? [] : res.error.issues.map((i) => String(i.path[0]));
};

describe('3 env.schema (Sprint 3 keys)', () => {
  it('`parseEslNodes` parses valid lists, allows empty, and rejects malformed or duplicate entries', () => {
    expect(parseEslNodes('')).toEqual([]);
    expect(parseEslNodes('127.0.0.1:8021')).toEqual([{ host: '127.0.0.1', port: 8021 }]);
    expect(parseEslNodes('fs1.internal:8021,fs2.internal:8022')).toEqual([
      { host: 'fs1.internal', port: 8021 },
      { host: 'fs2.internal', port: 8022 },
    ]);
    for (const bad of [
      '127.0.0.1',
      '127.0.0.1:0',
      '127.0.0.1:65536',
      '127.0.0.1:abc',
      'fs1:8021, fs2:8021',
      'fs1:8021,',
      'FS1.local:8021,fs1.local:8021',
      'http://127.0.0.1:8021',
    ]) {
      expect(parseEslNodes(bad), bad).toBeUndefined();
    }
  });

  it('`FS_ESL_NODES` defaults to `[]` outside production, and empty in production is an error', () => {
    const dev = envSchema.parse(validDev());
    expect(dev.FS_ESL_NODES).toEqual([]);
    expect(failedKeys({ ...validProd(), FS_ESL_NODES: '' })).toContain('FS_ESL_NODES');
    expect(failedKeys({ ...validDev(), FS_ESL_NODES: 'not-a-node' })).toContain('FS_ESL_NODES');
  });

  it('`FS_ESL_PASSWORD` is required (>= 32 chars) whenever `FS_ESL_NODES` is non-empty', () => {
    expect(failedKeys({ ...validDev(), FS_ESL_NODES: '127.0.0.1:8021' })).toContain('FS_ESL_PASSWORD');
    expect(failedKeys({ ...validDev(), FS_ESL_NODES: '127.0.0.1:8021', FS_ESL_PASSWORD: 'x'.repeat(31) })).toContain('FS_ESL_PASSWORD');
    expect(envSchema.safeParse({ ...validDev(), FS_ESL_NODES: '127.0.0.1:8021', FS_ESL_PASSWORD: 'x'.repeat(32) }).success).toBe(true);
  });

  it('`AUTH_COOKIE_SECURE` defaults to `true`, rejects non-boolean strings, and `false` is rejected in production', () => {
    expect(envSchema.parse(validDev()).AUTH_COOKIE_SECURE).toBe('true');
    expect(envSchema.parse({ ...validDev(), AUTH_COOKIE_SECURE: 'false' }).AUTH_COOKIE_SECURE).toBe('false');
    expect(failedKeys({ ...validProd(), AUTH_COOKIE_SECURE: 'false' })).toContain('AUTH_COOKIE_SECURE');
    for (const bad of ['1', '0', 'TRUE', '']) {
      expect(failedKeys({ ...validDev(), AUTH_COOKIE_SECURE: bad }), bad).toContain('AUTH_COOKIE_SECURE');
    }
  });

  it('`TRUST_PROXY_HOPS` defaults to 0 and accepts integers 0..3 only', () => {
    expect(envSchema.parse(validDev()).TRUST_PROXY_HOPS).toBe(0);
    for (const ok of ['0', '1', '2', '3']) {
      expect(envSchema.parse({ ...validDev(), TRUST_PROXY_HOPS: ok }).TRUST_PROXY_HOPS).toBe(Number(ok));
    }
    for (const bad of ['-1', '4', '1.5', 'abc']) {
      expect(failedKeys({ ...validDev(), TRUST_PROXY_HOPS: bad }), bad).toContain('TRUST_PROXY_HOPS');
    }
  });

  // L9: EslConnection writes `auth <password>\n\n`; a CR or LF in the password ends that frame early and the rest is
  // read by FreeSWITCH as a second command (e.g. `api ...`). Rejected at boot, and the value is never echoed.
  it('L9: `FS_ESL_PASSWORD` containing CR or LF is rejected (and not echoed); a long single-line one is accepted', () => {
    expect(envSchema.parse(validProd()).FS_ESL_PASSWORD).toBe(ESL_PW);
    for (const bad of [
      `${ESL_PW}\n`,
      `${ESL_PW}\r`,
      `${ESL_PW}\r\n`,
      `\n${ESL_PW}`,
      `${ESL_PW}\n\napi originate x &park`,
      `${ESL_PW.slice(0, 20)}\r${ESL_PW}`,
    ]) {
      const res = envSchema.safeParse({ ...validProd(), FS_ESL_PASSWORD: bad });
      expect(res.success, JSON.stringify(bad)).toBe(false);
      if (res.success) continue;
      const issue = res.error.issues.find((i) => i.path[0] === 'FS_ESL_PASSWORD');
      expect(issue?.message, JSON.stringify(bad)).toBe('must not contain CR or LF');
      expect(JSON.stringify(res.error.issues)).not.toContain(ESL_PW);
    }
    // Also in development (the rule is not production-only).
    expect(failedKeys({ ...validDev(), FS_ESL_NODES: '127.0.0.1:8021', FS_ESL_PASSWORD: `${ESL_PW}\n` })).toContain('FS_ESL_PASSWORD');
  });

  // D5 revised after spike S7: coturn checks the username timestamp only on Allocate, so a 12 h TURN TTL bought nothing
  // for live calls and only let a leaked or logged-out credential allocate longer. Default = the SIP TTL, 1 h.
  it('`TURN_CREDENTIAL_TTL_SECONDS` defaults to 3600 (not 43200) and enforces 60..86400', () => {
    expect(envSchema.parse(validDev()).TURN_CREDENTIAL_TTL_SECONDS).toBe(3600);
    expect(envSchema.parse(validDev()).TURN_CREDENTIAL_TTL_SECONDS).not.toBe(43200);
    for (const ok of ['60', '3600', '43200', '86400']) {
      expect(envSchema.parse({ ...validDev(), TURN_CREDENTIAL_TTL_SECONDS: ok }).TURN_CREDENTIAL_TTL_SECONDS).toBe(Number(ok));
    }
    for (const bad of ['59', '86401', '60.5', 'abc']) {
      expect(failedKeys({ ...validDev(), TURN_CREDENTIAL_TTL_SECONDS: bad }), bad).toContain('TURN_CREDENTIAL_TTL_SECONDS');
    }
  });

  it('no error message ever leaks a value', () => {
    const shortEsl = 'leaked-short-esl-secret-000';
    const badNodes = 'bad-esl-host-leak-me';
    const res = envSchema.safeParse({
      ...validProd(),
      FS_ESL_NODES: badNodes,
      FS_ESL_PASSWORD: shortEsl,
      TURN_CREDENTIAL_TTL_SECONDS: '12',
      TRUST_PROXY_HOPS: '99',
    });
    expect(res.success).toBe(false);
    if (res.success) return;
    const text = `${res.error.message} ${JSON.stringify(res.error.issues)}`;
    for (const secret of [shortEsl, badNodes, ESL_PW]) {
      expect(text).not.toContain(secret);
    }
  });
});
