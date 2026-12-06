// Spec 20 §10.2 dev-issuer (I) — `POST /dev/telephony/credentials` (D6, §8).
//
// CONTRACT (QA, Sprint 2) for WP5, beyond §8:
// - Body validation: `tenantSlug` must match ^[a-z0-9]{3,20}$ and `extension` ^[0-9]{3,6}$, both strings, else 400.
//   A well-formed slug that is not a fixture tenant is a 404 (same body as the other 404s), NOT a 400.
// - All three 404 cases return byte-identical bodies; `Cache-Control: no-store` on every response of the route.
// - The module is absent unless NODE_ENV !== 'production' && DEV_CREDENTIALS_ENABLED === 'true': with the flag off,
//   even a malformed body gets 404 (no validation runs, because no route exists).
// - The extension row is read through PrismaService.withTenant(<fixture TenantId>, ...) exactly once per request.
import { createHmac, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, expect, it, vi, type MockInstance } from 'vitest';
import type { PrismaService as PrismaServiceType } from '../../src/database/prisma.service.js';
import { ensureApiBuilt, freePort, postJson, runApiToExit, startApi, type HttpResult, type RunningApi } from '../helpers/api-process.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { FIXTURES, runDevSeed } from '../helpers/dev-fixtures.js';
import {
  TEST_DATABASE_MIGRATE_URL,
  TEST_KAMAILIO_AUTH_SECRET,
  TEST_SIP_DOMAIN,
  TEST_SIP_TTL_SECONDS,
  TEST_SIP_WSS_URL,
  TEST_TURN_TTL_DISTINCT_SECONDS,
  TEST_TURN_AUTH_SECRET,
  TEST_TURN_URLS,
  apiTestEnv,
  applyApiTestEnv,
  describeDb,
} from '../helpers/env.js';

const ROUTE = '/dev/telephony/credentials';
// Spec 21 D5: SIP and TURN TTLs are independent. Both default to 3600 since M3 (apiTestEnv mirrors that), so this
// API runs with a DISTINCT TURN TTL (7200): equal values could not show that TURN really reads its own setting.
const TTL = Number(TEST_SIP_TTL_SECONDS);
const TURN_TTL = Number(TEST_TURN_TTL_DISTINCT_SECONDS);

const hmac = (secret: string, data: string) => createHmac('sha1', secret).update(data).digest('base64');

/** Resets the test DB, runs the real dev seed, and adds a DISABLED devtest extension 1003. */
async function seedFixtures(owner: PgPool): Promise<void> {
  await resetDb(owner);
  const seed = await runDevSeed(TEST_DATABASE_MIGRATE_URL);
  if (seed.code !== 0) throw new Error(`db:seed:dev failed (${seed.code}):\n${seed.output}`);
  const tid = FIXTURES.devtest.id;
  await asOwner(owner, tid, async (c) => {
    const userId = randomUUID();
    await c.query(
      `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, updated_at)
       VALUES ($1, $2, 'disabled-1003@example.invalid', 'not-a-real-hash', 'Disabled', 'Ext', now())`,
      [userId, tid],
    );
    await c.query(
      // Spec 21 L-a: tenant_slug is NOT NULL and pinned to tenants(id, slug); sip_user must be <slug>-<ext>.
      `INSERT INTO sip_extensions (id, tenant_id, user_id, extension_number, sip_user, tenant_slug, enabled)
       VALUES ($1, $2, $3, '1003', 'devtest-1003', 'devtest', false)`,
      [randomUUID(), tid, userId],
    );
  });
}

describeDb('2 dev-issuer', () => {
  let owner: PgPool;
  let api: RunningApi;
  const post = (body: unknown) => postJson(`${api.base}${ROUTE}`, body);

  beforeAll(async () => {
    await ensureApiBuilt();
    owner = ownerPool();
    await seedFixtures(owner);
    expect(TURN_TTL, 'independence needs two different TTLs').not.toBe(TTL);
    api = await startApi(apiTestEnv({ DEV_CREDENTIALS_ENABLED: 'true', TURN_CREDENTIAL_TTL_SECONDS: TEST_TURN_TTL_DISTINCT_SECONDS }));
  }, 320_000);

  afterAll(async () => {
    await api?.stop();
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  it('the dev seed created exactly the §8 fixtures (control for the rest of this suite)', async () => {
    for (const [slug, f] of Object.entries(FIXTURES)) {
      const rows = await asOwner(
        owner,
        f.id,
        async (c) =>
          (
            await c.query<{ slug: string; sip_user: string; extension_number: string; enabled: boolean; email: string }>(
              `SELECT t.slug, e.sip_user, e.extension_number, e.enabled, u.email
               FROM sip_extensions e JOIN tenants t ON t.id = e.tenant_id JOIN users u ON u.id = e.user_id
              WHERE e.tenant_id = $1 AND e.enabled ORDER BY e.extension_number`,
              [f.id],
            )
          ).rows,
      );
      expect(rows.map((r) => r.extension_number)).toEqual([...f.extensions]);
      for (const r of rows) {
        expect(r.slug).toBe(slug);
        expect(r.sip_user).toBe(`${slug}-${r.extension_number}`);
        expect(r.email).toMatch(/@example\.invalid$/);
      }
    }
  });

  // Spec 21 §6: "The dev issuer returns the same shape" as GET /telephony/credentials (Sprint 2 contract change):
  // `turnExpiresAt` and `refreshAt` are added, and TURN has its own TTL (D5), so its username differs from SIP's.
  it('200 with the exact shape for `devtest/1001` (spec 21 §6 shape: same as /telephony/credentials)', async () => {
    const before = Math.floor(Date.now() / 1000);
    const res = await post({ tenantSlug: 'devtest', extension: '1001' });
    const after = Math.floor(Date.now() / 1000);
    expect(res.status, res.body).toBe(200);
    expect(String(res.headers['content-type'])).toMatch(/^application\/json/);
    const body = JSON.parse(res.body) as {
      sip: { username: string; password: string; uri: string; wsServer: string; realm: string };
      turn: { urls: string[]; username: string; credential: string };
      ttlSeconds: number;
      expiresAt: string;
      turnExpiresAt: string;
      refreshAt: string;
    };
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'refreshAt', 'sip', 'ttlSeconds', 'turn', 'turnExpiresAt']);
    expect(Object.keys(body.sip).sort()).toEqual(['password', 'realm', 'uri', 'username', 'wsServer']);
    expect(Object.keys(body.turn).sort()).toEqual(['credential', 'urls', 'username']);
    const m = /^(\d+):devtest-1001$/.exec(body.sip.username);
    expect(m, body.sip.username).not.toBeNull();
    const expiry = Number(m![1]);
    expect(expiry).toBeGreaterThanOrEqual(before + TTL);
    expect(expiry).toBeLessThanOrEqual(after + TTL);
    expect(body.sip.password).toBe(hmac(TEST_KAMAILIO_AUTH_SECRET, body.sip.username));
    expect(body.sip.uri).toBe(`sip:devtest-1001@${TEST_SIP_DOMAIN}`);
    expect(body.sip.wsServer).toBe(TEST_SIP_WSS_URL);
    expect(body.sip.realm).toBe(TEST_SIP_DOMAIN);
    expect(body.turn.urls).toEqual(TEST_TURN_URLS.split(','));
    // D5: TURN has its own expiry; same sip user, different timestamp.
    const tm = /^(\d+):devtest-1001$/.exec(body.turn.username);
    expect(tm, body.turn.username).not.toBeNull();
    const turnExpiry = Number(tm![1]);
    expect(turnExpiry).toBeGreaterThanOrEqual(before + TURN_TTL);
    expect(turnExpiry).toBeLessThanOrEqual(after + TURN_TTL);
    expect(body.turn.credential).toBe(hmac(TEST_TURN_AUTH_SECRET, body.turn.username));
    expect(body.ttlSeconds).toBe(TTL);
    expect(body.expiresAt).toBe(new Date(expiry * 1000).toISOString());
    expect(body.turnExpiresAt).toBe(new Date(turnExpiry * 1000).toISOString());
    // refreshAt = 80 % of the SIP TTL from issue (allow the 1 s the request may straddle).
    const refreshAt = Date.parse(body.refreshAt) / 1000;
    expect(refreshAt).toBeGreaterThanOrEqual(before + Math.floor(TTL * 0.8) - 1);
    expect(refreshAt).toBeLessThanOrEqual(after + Math.ceil(TTL * 0.8) + 1);
    expect(refreshAt).toBeLessThan(expiry);
  });

  it('the same extension number in the other tenant yields that tenant’s sip user', async () => {
    const res = await post({ tenantSlug: 'devother', extension: '1001' });
    expect(res.status, res.body).toBe(200);
    const body = JSON.parse(res.body) as { sip: { username: string; uri: string } };
    expect(body.sip.username).toMatch(/^\d+:devother-1001$/);
    expect(body.sip.uri).toBe(`sip:devother-1001@${TEST_SIP_DOMAIN}`);
  });

  it('404 with the identical body for an unknown extension, an unknown tenant and a disabled extension', async () => {
    const cases: Array<[string, HttpResult]> = [
      ['unknown extension', await post({ tenantSlug: 'devtest', extension: '9999' })],
      ['unknown tenant', await post({ tenantSlug: 'nosuchtenant', extension: '1001' })],
      ['disabled extension', await post({ tenantSlug: 'devtest', extension: '1003' })],
    ];
    for (const [label, r] of cases) expect(r.status, `${label}: ${r.body}`).toBe(404);
    const bodies = new Set(cases.map(([, r]) => r.body));
    expect(bodies.size, `bodies differ: ${JSON.stringify(cases.map(([l, r]) => [l, r.body]))}`).toBe(1);
    // The body echoes none of the inputs.
    const text = cases[0]![1].body;
    expect(text).not.toMatch(/9999|nosuchtenant|1003|disabled/i);
  });

  it('400 for a bad body', async () => {
    const bad: unknown[] = [
      {},
      { tenantSlug: 'devtest' },
      { extension: '1001' },
      { tenantSlug: 'devtest', extension: 'abc' },
      { tenantSlug: 'devtest', extension: '12' },
      { tenantSlug: 'devtest', extension: '1234567' },
      { tenantSlug: 'devtest', extension: 1001 },
      { tenantSlug: 'DevTest', extension: '1001' },
      { tenantSlug: 'dev-test', extension: '1001' },
      { tenantSlug: "devtest' OR 1=1--", extension: '1001' },
      'not json at all',
      [],
    ];
    for (const b of bad) {
      const r = await post(b);
      expect(r.status, `${JSON.stringify(b)} -> ${r.status} ${r.body}`).toBe(400);
      expect(r.body).not.toMatch(/\n\s+at\s|stack/i);
    }
  });

  it('`Cache-Control: no-store`', async () => {
    for (const [body, status] of [
      [{ tenantSlug: 'devtest', extension: '1002' }, 200],
      [{ tenantSlug: 'devtest', extension: '9999' }, 404],
    ] as const) {
      const r = await post(body);
      expect(r.status).toBe(status);
      expect(String(r.headers['cache-control'] ?? ''), `${status}`).toMatch(/\bno-store\b/);
    }
  });

  it('db:seed:dev refuses to run in production', async () => {
    const res = await runDevSeed(TEST_DATABASE_MIGRATE_URL, { NODE_ENV: 'production' });
    expect(res.code, res.output).not.toBe(0);
    expect(res.output).toMatch(/production/i);
  }, 200_000);
});

describeDb('2 dev-issuer gating (D6)', () => {
  beforeAll(async () => {
    await ensureApiBuilt();
  }, 320_000);

  it('the route returns 404 when the app boots with `DEV_CREDENTIALS_ENABLED=false`', async () => {
    const api = await startApi(apiTestEnv({ DEV_CREDENTIALS_ENABLED: 'false' }));
    try {
      for (const body of [{ tenantSlug: 'devtest', extension: '1001' }, { tenantSlug: 'BAD', extension: 'x' }, {}]) {
        const r = await postJson(`${api.base}${ROUTE}`, body);
        expect(r.status, `${JSON.stringify(body)} -> ${r.body}`).toBe(404);
      }
      const rev = await postJson(`${api.base}/dev/telephony/revoke`, { tenantSlug: 'devtest', extension: '1001' });
      expect(rev.status).toBe(404);
    } finally {
      await api.stop();
    }
  });

  it('the app refuses to boot with production + true', async () => {
    const env = apiTestEnv({
      NODE_ENV: 'production',
      WEB_ORIGIN: 'https://app.azidtalk.example',
      DEV_CREDENTIALS_ENABLED: 'true',
      PORT: String(await freePort()),
    });
    const res = await runApiToExit(env, 20_000);
    expect(res.timedOut, `production + DEV_CREDENTIALS_ENABLED=true kept running:\n${res.output}`).toBe(false);
    expect(res.code, res.output).not.toBe(0);
    expect(res.output).toContain('DEV_CREDENTIALS_ENABLED');
    expect(res.output).not.toContain(env.KAMAILIO_AUTH_SECRET!);
  });
});

describeDb('2 dev-issuer reads only through withTenant (spy)', () => {
  let owner: PgPool;
  let app: INestApplication | undefined;
  let base = '';
  let spy: MockInstance<PrismaServiceType['withTenant']> | undefined;
  const spied = (): MockInstance<PrismaServiceType['withTenant']> => {
    if (!spy) throw new Error('withTenant spy not installed (beforeAll failed)');
    return spy;
  };

  beforeAll(async () => {
    owner = ownerPool();
    await seedFixtures(owner);
    applyApiTestEnv({ DEV_CREDENTIALS_ENABLED: 'true' });
    vi.resetModules();
    const { PrismaService } = await import('../../src/database/prisma.service.js');
    spy = vi.spyOn(PrismaService.prototype, 'withTenant');
    // QueuedRecoveryBoot runs a restart sweep at bootstrap (not awaited) and that sweep reads through withTenant too.
    // Watch it so the test can wait for its first pass before counting the request's own reads.
    const { QueuedMessageRecovery } = await import('../../src/modules/messaging/queued-recovery.js');
    const sweepSpy = vi.spyOn(QueuedMessageRecovery.prototype, 'sweep');
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    await Promise.allSettled(sweepSpy.mock.results.flatMap((r) => (r.type === 'return' ? [r.value] : [])));
    spied().mockClear();
    const server = app.getHttpServer() as Server;
    const addr = server.address() as AddressInfo;
    base = `http://127.0.0.1:${addr.port}`;
  }, 320_000);

  afterAll(async () => {
    spy?.mockRestore();
    await app?.close();
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  it('reads go only through `withTenant` with the fixture TenantId', async () => {
    for (const [slug, f] of Object.entries(FIXTURES)) {
      spied().mockClear();
      const r = await postJson(`${base}${ROUTE}`, { tenantSlug: slug, extension: '1002' });
      expect(r.status, r.body).toBe(200);
      expect(spied()).toHaveBeenCalledTimes(1);
      expect(spied().mock.calls[0]?.[0]).toBe(f.id);
    }
    // An unknown tenant never reaches the database at all (resolved from the static fixture map).
    spied().mockClear();
    const r = await postJson(`${base}${ROUTE}`, { tenantSlug: 'nosuchtenant', extension: '1002' });
    expect(r.status).toBe(404);
    expect(spied()).not.toHaveBeenCalled();
  });
});
