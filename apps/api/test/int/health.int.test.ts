// Spec 19 §8 1.4 health.int.test.ts (I) — black-box against `node dist/main.js`.
// "DB down" / "Postgres restarts" are simulated with a TCP proxy between the API and Postgres, so the test is
// deterministic and doesn't need to restart the shared container.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { PgProxy, ensureApiBuilt, httpRequest, startApi, type RunningApi } from '../helpers/api-process.js';
import { TEST_DATABASE_URL, apiTestEnv, describeDb } from '../helpers/env.js';

function assertNoLeak(res: { headers: Record<string, unknown>; body: string }) {
  expect(res.headers['x-powered-by']).toBeUndefined();
  expect(res.body).not.toMatch(/\bstack\b/i);
  expect(res.body).not.toMatch(/\n\s+at\s|\(\/|[A-Za-z]:\\/); // stack frames / file paths
  expect(res.body).not.toMatch(/PostgreSQL|Prisma|NestJS|\d+\.\d+\.\d+/i); // versions / internals
}

describeDb('1.4 health', () => {
  let proxy: PgProxy;
  let api: RunningApi;

  beforeAll(async () => {
    await ensureApiBuilt();
    const target = new URL(TEST_DATABASE_URL);
    proxy = new PgProxy(target.hostname, Number(target.port || 5432));
    await proxy.up();
    api = await startApi(apiTestEnv({ DATABASE_URL: proxy.wrap(TEST_DATABASE_URL) }));
  }, 320_000);

  afterAll(async () => {
    await api?.stop();
    await proxy?.down();
  });

  it("`200 {status:'ok',db:'up',esl:'disabled'}` without auth", async () => {
    const res = await httpRequest(`${api.base}/health`);
    expect(res.status, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: 'ok', db: 'up', esl: 'disabled' });
  });

  it("`503 {status:'error',db:'down',esl:'disabled'}` when the DB is down", async () => {
    await proxy.down();
    try {
      const res = await httpRequest(`${api.base}/health`, { timeoutMs: 15_000 });
      expect(res.status, res.body).toBe(503);
      expect(JSON.parse(res.body)).toEqual({ status: 'error', db: 'down', esl: 'disabled' });
      assertNoLeak(res);
    } finally {
      await proxy.up();
    }
  }, 30_000);

  it('returns to 200 after Postgres restarts, without restarting the API', async () => {
    const pid = api.child.pid;
    await proxy.down();
    expect((await httpRequest(`${api.base}/health`, { timeoutMs: 15_000 })).status).toBe(503);
    await proxy.up(); // "Postgres is back"
    const deadline = Date.now() + 15_000;
    let last = 0;
    while (Date.now() < deadline) {
      last = (await httpRequest(`${api.base}/health`, { timeoutMs: 5_000 })).status;
      if (last === 200) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(last, 'pool did not recover within 15 s').toBe(200);
    expect(api.child.exitCode).toBeNull();
    expect(api.child.pid).toBe(pid);
  }, 60_000);

  it('no `x-powered-by` header and no stack trace', async () => {
    const ok = await httpRequest(`${api.base}/health`);
    assertNoLeak(ok);
    // Error paths too: an unknown route and a bad method.
    for (const [method, path] of [
      ['GET', '/definitely-not-a-route'],
      ['POST', '/health'],
    ] as const) {
      const res = await httpRequest(`${api.base}${path}`, { method });
      expect(res.status).toBeGreaterThanOrEqual(400);
      assertNoLeak(res);
    }
  });
});
