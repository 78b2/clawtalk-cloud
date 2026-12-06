// Spec 19 §8 1.4 cors.int.test.ts (I) — CORS is configured in main.ts, so test the real process.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ensureApiBuilt, httpRequest, startApi, type RunningApi } from '../helpers/api-process.js';
import { TEST_WEB_ORIGIN, apiTestEnv, describeDb } from '../helpers/env.js';

describeDb('1.4 cors', () => {
  let api: RunningApi;

  beforeAll(async () => {
    await ensureApiBuilt();
    api = await startApi(apiTestEnv());
  }, 320_000);

  afterAll(async () => {
    await api?.stop();
  });

  const preflight = (origin: string) =>
    httpRequest(`${api.base}/health`, {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' },
    });

  it('a preflight from `WEB_ORIGIN` is allowed', async () => {
    const res = await preflight(TEST_WEB_ORIGIN);
    expect(res.status).toBeGreaterThanOrEqual(200);
    expect(res.status).toBeLessThan(300);
    expect(res.headers['access-control-allow-origin']).toBe(TEST_WEB_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('a preflight from `https://evil.example` gets no ACAO header', async () => {
    const res = await preflight('https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).not.toBe('true');
    // A plain cross-origin GET doesn't get one either (no reflection, no wildcard).
    const get = await httpRequest(`${api.base}/health`, { headers: { Origin: 'https://evil.example' } });
    expect(get.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('L7: `Origin: null` (sandboxed iframe, file://) gets no ACAO header', async () => {
    const res = await preflight('null');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).not.toBe('true');
    const get = await httpRequest(`${api.base}/health`, { headers: { Origin: 'null' } });
    expect(get.headers['access-control-allow-origin']).toBeUndefined();
    expect(get.headers['access-control-allow-credentials']).not.toBe('true');
  });
});
