// Sprint 9 number provisioning over HTTP: RBAC, the purchase gate (token required, single use, bound to number and
// tenant, 5-minute Redis TTL), duplicate orders, release refusal for in-use numbers, tenant isolation and the audit
// table. Real Postgres (RLS) and real Redis (token store); the carrier is the in-memory double.
import { createHash, randomUUID } from 'node:crypto';
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { InventoryNumber } from '@azidtalk/shared-types';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';
import { seedAuthFixtures, type AuthFixtures, type AuthTenantFixture } from '../helpers/auth-fixtures.js';
import type { InMemoryNumberProvider } from '../../src/modules/numbers/in-memory-number-provider.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };
const price = { amount: '1.00', currency: 'USD' };
const free = { amount: '0.00', currency: 'USD' };
const inv = (numberE164: string): InventoryNumber => ({
  numberE164,
  countryCode: 'US',
  areaCode: '555',
  locality: 'Testville',
  numberType: 'LOCAL',
  monthlyPrice: price,
  setupPrice: free,
});
const SEED = [inv('+15550100'), inv('+15550101'), inv('+15550102'), inv('+15550103')];

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

describeRedis('Sprint 9 number provisioning', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let provider: InMemoryNumberProvider;
  let ip = 1;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { NUMBER_PROVIDER } = await import('../../src/modules/numbers/numbers.constants.js');
    const { InMemoryNumberProvider: Double } = await import('../../src/modules/numbers/in-memory-number-provider.js');
    provider = new Double(SEED);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(NUMBER_PROVIDER)
      .useValue(provider)
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (redis) {
      await clearFixtureRedisKeys(redis).catch(() => undefined);
      await clearTokenKeys().catch(() => undefined);
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await clearFixtureRedisKeys(redis);
    await clearTokenKeys();
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    provider.reset();
  });

  async function clearTokenKeys() {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'numbers:order-token:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await redis.del(...keys);
    } while (cursor !== '0');
  }

  async function login(email: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .set({ ...CSRF, 'x-forwarded-for': `198.51.100.${(ip++ % 200) + 1}` })
      .send({ email, password: fx.password });
    expect(res.status, res.text).toBe(200);
    return (res.body as { accessToken: string }).accessToken;
  }

  const api = (method: 'get' | 'post' | 'delete', path: string, token: string, body?: object) => {
    const r = request(app.getHttpServer())[method](path).set('Authorization', `Bearer ${token}`);
    return body ? r.send(body) : r;
  };
  const preview = (token: string, numberE164: string) => api('post', '/numbers/inventory/preview', token, { numberE164 });
  const order = (token: string, numberE164: string, confirmationToken?: string) =>
    api('post', '/numbers/inventory/order', token, confirmationToken === undefined ? { numberE164 } : { numberE164, confirmationToken });
  const tokenOf = async (token: string, numberE164: string) =>
    ((await preview(token, numberE164).expect(200)).body as { confirmationToken: string }).confirmationToken;

  /** The owner role is subject to FORCE RLS, so every read of tenant tables runs inside that tenant's context. */
  async function didRows(t: AuthTenantFixture): Promise<Array<{ tenant_id: string; number: string; id: string }>> {
    return asOwner(owner, t.id, async (c) => (await c.query(`SELECT id, tenant_id, number FROM did_numbers ORDER BY number`)).rows);
  }
  async function allDidRows() {
    return [...(await didRows(fx.A)), ...(await didRows(fx.B))].sort((x, y) => x.number.localeCompare(y.number));
  }
  async function didIdOf(t: AuthTenantFixture, number: string): Promise<string> {
    const rows = await didRows(t);
    const row = rows.find((r) => r.number === number);
    if (!row) throw new Error(`no did row for ${number}`);
    return row.id;
  }
  async function auditOf(t: AuthTenantFixture) {
    return asOwner(owner, t.id, async (c) =>
      (await c.query<{ action: string; number: string; actor_user_id: string; tenant_id: string }>(
        `SELECT action, number, actor_user_id, tenant_id FROM number_assignment_audit ORDER BY created_at, action`,
      )).rows,
    );
  }

  it('search: a supervisor can search the inventory; an agent cannot', async () => {
    const sup = await login(fx.A.supervisor.email);
    const agent = await login(fx.A.agent1.email);
    const res = await api('get', '/numbers/inventory/search?countryCode=US&areaCode=555&limit=2', sup).expect(200);
    expect((res.body as InventoryNumber[]).map((n) => n.numberE164)).toHaveLength(2);
    await api('get', '/numbers/inventory/search?countryCode=US', agent).expect(403);
  });

  it('preview then order: the number is assigned to the caller tenant and an ASSIGN audit row records the actor', async () => {
    const admin = await login(fx.A.admin.email);
    const p = await preview(admin, '+15550100').expect(200);
    const body = p.body as { confirmationToken: string; monthlyPrice: typeof price };
    expect(body.monthlyPrice).toEqual(price);
    expect(body.confirmationToken.length).toBeGreaterThanOrEqual(43);

    const created = await order(admin, '+15550100', body.confirmationToken).expect(201);
    expect(created.body).toMatchObject({ number: '+15550100' });
    expect((await didRows(fx.A)).map((r) => ({ tenant_id: r.tenant_id, number: r.number }))).toEqual([
      { tenant_id: fx.A.id, number: '+15550100' },
    ]);
    expect(await auditOf(fx.A)).toEqual([{ tenant_id: fx.A.id, action: 'ASSIGN', number: '+15550100', actor_user_id: fx.A.admin.id }]);
    expect((await provider.listOwned()).map((n) => n.numberE164)).toEqual(['+15550100']);
  });

  it('an order without a token is refused with 403 and buys nothing', async () => {
    const admin = await login(fx.A.admin.email);
    await order(admin, '+15550100')
      .expect(403)
      .expect((r) => expect((r.body as { error: string }).error).toBe('confirmation_required'));
    expect(await provider.listOwned()).toEqual([]);
    expect(await allDidRows()).toEqual([]);
  });

  it('a token is single use over HTTP: the second order with the same token is refused', async () => {
    const admin = await login(fx.A.admin.email);
    const confirmationToken = await tokenOf(admin, '+15550100');
    await order(admin, '+15550100', confirmationToken).expect(201);
    await order(admin, '+15550100', confirmationToken).expect(403);
    expect(await provider.listOwned()).toHaveLength(1);
    expect(await allDidRows()).toHaveLength(1);
  });

  it('a token is bound to its number: another number is refused, and that attempt burns the token', async () => {
    const admin = await login(fx.A.admin.email);
    const confirmationToken = await tokenOf(admin, '+15550100');
    await order(admin, '+15550101', confirmationToken).expect(403);
    await order(admin, '+15550100', confirmationToken).expect(403);
    expect(await provider.listOwned()).toEqual([]);
  });

  it('a token is bound to its tenant: tenant B cannot use tenant A token, and A cannot reuse it either', async () => {
    const adminA = await login(fx.A.admin.email);
    const adminB = await login(fx.B.admin.email);
    const confirmationToken = await tokenOf(adminA, '+15550100');
    await order(adminB, '+15550100', confirmationToken).expect(403);
    await order(adminA, '+15550100', confirmationToken).expect(403);
    expect(await allDidRows()).toEqual([]);
  });

  it('a token expires: Redis holds it for 300 s, and a token that has expired is refused', async () => {
    const admin = await login(fx.A.admin.email);
    const confirmationToken = await tokenOf(admin, '+15550100');
    const key = `numbers:order-token:${digest(confirmationToken)}`;
    const ttlMs = await redis.pttl(key);
    expect(ttlMs).toBeGreaterThan(299_000);
    expect(ttlMs).toBeLessThanOrEqual(300_000);

    await redis.pexpire(key, 1);
    await new Promise((r) => setTimeout(r, 20));
    await order(admin, '+15550100', confirmationToken).expect(403);
    expect(await provider.listOwned()).toEqual([]);
  });

  it('a duplicate order fails safely: the second tenant gets 409, with one purchase and one assignment row', async () => {
    const adminA = await login(fx.A.admin.email);
    const adminB = await login(fx.B.admin.email);
    const tokenA = await tokenOf(adminA, '+15550100');
    const tokenB = await tokenOf(adminB, '+15550100');

    await order(adminA, '+15550100', tokenA).expect(201);
    await order(adminB, '+15550100', tokenB)
      .expect(409)
      .expect((r) => expect((r.body as { error: string }).error).toBe('number_taken'));

    expect(await provider.listOwned()).toHaveLength(1);
    expect((await allDidRows()).map((r) => ({ tenant_id: r.tenant_id, number: r.number }))).toEqual([
      { tenant_id: fx.A.id, number: '+15550100' },
    ]);
  });

  it('release: an unused number goes back to the carrier (204), its row is removed and a RELEASE audit row is written', async () => {
    const admin = await login(fx.A.admin.email);
    await order(admin, '+15550100', await tokenOf(admin, '+15550100')).expect(201);
    const id = await didIdOf(fx.A, '+15550100');

    await api('post', `/numbers/${id}/release`, admin).expect(204);

    expect(await allDidRows()).toEqual([]);
    expect(await provider.listOwned()).toEqual([]);
    expect((await auditOf(fx.A)).map((r) => r.action)).toEqual(['ASSIGN', 'RELEASE']);
  });

  it('release refuses a number that a call flow still uses (409 number_in_use) and the carrier keeps it', async () => {
    const admin = await login(fx.A.admin.email);
    await order(admin, '+15550100', await tokenOf(admin, '+15550100')).expect(201);
    const id = await didIdOf(fx.A, '+15550100');
    const flowId = randomUUID();
    await asOwner(owner, fx.A.id, async (c) => {
      await c.query(
        `INSERT INTO call_flows (id, tenant_id, name, flow_json, updated_at) VALUES ($1, $2, 'Main', '{"entryNodeId":"entry","nodes":[],"edges":[]}', now())`,
        [flowId, fx.A.id],
      );
      await c.query(`UPDATE did_numbers SET call_flow_id = $1 WHERE id = $2`, [flowId, id]);
    });

    await api('post', `/numbers/${id}/release`, admin)
      .expect(409)
      .expect((r) => expect((r.body as { error: string }).error).toBe('number_in_use'));
    expect((await provider.listOwned()).map((n) => n.numberE164)).toEqual(['+15550100']);
    expect(await didRows(fx.A)).toHaveLength(1);
  });

  it('release refuses a number that a campaign uses as caller ID (409 number_in_use), whatever the campaign status', async () => {
    const admin = await login(fx.A.admin.email);
    await order(admin, '+15550100', await tokenOf(admin, '+15550100')).expect(201);
    const id = await didIdOf(fx.A, '+15550100');
    await asOwner(owner, fx.A.id, (c) =>
      c.query(
        `INSERT INTO campaigns (id, tenant_id, name, status, caller_did_id, voicemail_audio, updated_at) VALUES ($1, $2, 'Spring', 'DRAFT', $3, 'local_stream://moh', now())`,
        [randomUUID(), fx.A.id, id],
      ),
    );

    await api('post', `/numbers/${id}/release`, admin)
      .expect(409)
      .expect((r) => expect((r.body as { error: string }).error).toBe('number_in_use'));
    expect((await provider.listOwned()).map((n) => n.numberE164)).toEqual(['+15550100']);
    expect(await didRows(fx.A)).toHaveLength(1);
  });

  it("release of another tenant's number answers 404 and the number stays assigned", async () => {
    const adminA = await login(fx.A.admin.email);
    const adminB = await login(fx.B.admin.email);
    await order(adminA, '+15550100', await tokenOf(adminA, '+15550100')).expect(201);
    const id = await didIdOf(fx.A, '+15550100');

    await api('post', `/numbers/${id}/release`, adminB).expect(404);
    expect(await didRows(fx.A)).toHaveLength(1);
    expect(await provider.listOwned()).toHaveLength(1);
  });

  it('agents and supervisors cannot preview, order or release (403)', async () => {
    const agent = await login(fx.A.agent1.email);
    const sup = await login(fx.A.supervisor.email);
    await preview(agent, '+15550100').expect(403);
    await preview(sup, '+15550100').expect(403);
    await order(agent, '+15550100', 'x'.repeat(43)).expect(403);
    await order(sup, '+15550100', 'x'.repeat(43)).expect(403);
    await api('post', `/numbers/${randomUUID()}/release`, sup).expect(403);
    expect(await provider.listOwned()).toEqual([]);
  });
});
