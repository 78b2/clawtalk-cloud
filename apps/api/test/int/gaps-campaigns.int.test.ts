// QA gap tests for Do-Not-Call flags on stored contacts (Sprint 8 tasks 8.2 and 8.9, vault 28 section 5). Real HTTP,
// PostgreSQL with FORCE RLS and Redis. Covers: removing a tenant-wide DNC entry does not restore the contacts it flagged, and
// a campaign DNC entry flags only the contacts of its own campaign.
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { CAMPAIGN_VOICEMAIL_PROMPTS, type CampaignRecord, type ContactImportResult, type DncEntryRecord } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import type { QueryResultRow } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_USER_PASSWORD, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const RING_SALES = '0a0b0c0d-1111-4222-8333-444455556666';
const DID_A_ON = '20000000-0000-4000-8000-000000000001';
const MAPPING = { phone: 'phone', firstName: 'first', lastName: 'last', custom: { budget: 'budget' } };
const HEADER = 'phone,first,last,budget';

describeRedis('gap: DNC flags on stored contacts (vault 28 section 5)', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (redis) {
      await clearFixtureRedisKeys(redis).catch(() => undefined);
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await clearFixtureRedisKeys(redis);
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    await asOwner(owner, fx.A.id, async (c) => {
      await c.query(
        `INSERT INTO did_numbers (id, tenant_id, tenant_slug, number, enabled, updated_at) VALUES ($1, $2, $3, '+15550100', true, now())`,
        [DID_A_ON, fx.A.id, fx.A.slug],
      );
      await c.query(`INSERT INTO ring_groups (id, tenant_id, name, updated_at) VALUES ($1, $2, 'Sales', now())`, [RING_SALES, fx.A.id]);
    });
  });

  const login = async (email: string, ip: string) => {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .set({ Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1', 'x-forwarded-for': ip })
      .send({ email, password: TEST_USER_PASSWORD });
    expect(res.status, `login ${email}: ${res.text}`).toBe(200);
    return res.body.accessToken as string;
  };
  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const readAs = <T extends QueryResultRow = Record<string, unknown>>(tenantId: string, sql: string, params: unknown[] = []) =>
    asOwner(owner, tenantId, (c) => c.query<T>(sql, params));

  async function createCampaign(token: string, overrides: Record<string, unknown> = {}): Promise<CampaignRecord> {
    const res = await http()
      .post('/campaigns')
      .set(auth(token))
      .send({ name: 'Spring', callerNumber: '+15550100', voicemailAudio: CAMPAIGN_VOICEMAIL_PROMPTS[0].value, ringGroupId: RING_SALES, ...overrides });
    expect(res.status, res.text).toBe(201);
    return res.body as CampaignRecord;
  }

  const upload = (token: string, campaignId: string, csv: string) =>
    http()
      .post(`/campaigns/${campaignId}/contacts/import?mapping=${encodeURIComponent(JSON.stringify(MAPPING))}`)
      .set(auth(token))
      .set('Content-Type', 'text/csv')
      .send(csv);

  /** The stored status of one contact of one campaign, read as the tenant. */
  async function statusOf(campaignId: string, phone: string): Promise<string | undefined> {
    const { rows } = await readAs<{ status: string }>(
      fx.A.id,
      `SELECT status FROM campaign_contacts WHERE tenant_id = $1 AND campaign_id = $2 AND phone = $3`,
      [fx.A.id, campaignId, phone],
    );
    return rows[0]?.status;
  }

  it('removing a tenant-wide DNC entry does not restore the contacts it flagged (vault 28 section 5)', async () => {
    const admin = await login(fx.A.admin.email, '198.51.100.80');
    const campaign = await createCampaign(admin);
    const up = (await upload(admin, campaign.id, `${HEADER}\n+15550000001,a,b,1\n+15550000002,c,d,2\n`)).body as ContactImportResult;
    expect(up.accepted).toBe(2);

    const added = await http().post('/dnc').set(auth(admin)).send({ phone: '+15550000001' });
    expect(added.status).toBe(201);
    expect(await statusOf(campaign.id, '+15550000001')).toBe('SUPPRESSED_DNC');

    expect((await http().delete(`/dnc/${(added.body as DncEntryRecord).id}`).set(auth(admin))).status).toBe(204);
    // The removed entry does not make the stored contact PENDING again; the untouched contact stays PENDING.
    expect(await statusOf(campaign.id, '+15550000001')).toBe('SUPPRESSED_DNC');
    expect(await statusOf(campaign.id, '+15550000002')).toBe('PENDING');
  });

  it('a campaign DNC entry flags only the contacts of its own campaign; the same number in another campaign stays PENDING', async () => {
    const admin = await login(fx.A.admin.email, '198.51.100.81');
    const first = await createCampaign(admin);
    const second = await createCampaign(admin, { name: 'Other' });
    expect(((await upload(admin, first.id, `${HEADER}\n+15550000005,a,b,1\n`)).body as ContactImportResult).accepted).toBe(1);
    expect(((await upload(admin, second.id, `${HEADER}\n+15550000005,a,b,1\n`)).body as ContactImportResult).accepted).toBe(1);

    const entry = await http().post(`/campaigns/${first.id}/dnc`).set(auth(admin)).send({ phone: '+15550000005' });
    expect(entry.status).toBe(201);
    expect(await statusOf(first.id, '+15550000005')).toBe('SUPPRESSED_DNC');
    expect(await statusOf(second.id, '+15550000005')).toBe('PENDING');
  });
});
