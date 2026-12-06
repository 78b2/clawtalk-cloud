// Sprint 8 (tasks 8.1, 8.2, 8.9): campaigns CRUD and RBAC, the caller-ID (DID) check, contact-list upload through the
// real HTTP path (10k rows, per-row errors, 2 MB cap), Do-Not-Call enforcement and audit, and RLS on the new tables.
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { CAMPAIGN_VOICEMAIL_PROMPTS, type CampaignRecord, type ContactImportResult, type DncEntryRecord } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import type { QueryResultRow } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { appPool, asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_USER_PASSWORD, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const RING_SALES = '0a0b0c0d-1111-4222-8333-444455556666';
const RING_B = '0a0b0c0d-7777-4888-8999-aaaabbbbcccc';
const DID_A_ON = '20000000-0000-4000-8000-000000000001';
const DID_A_OFF = '20000000-0000-4000-8000-000000000002';
const DID_B_ON = '20000000-0000-4000-8000-000000000003';
const MAPPING = { phone: 'phone', firstName: 'first', lastName: 'last', custom: { budget: 'budget' } };
const HEADER = 'phone,first,last,budget';

const phoneOf = (i: number) => `+1555${String(i).padStart(7, '0')}`;

/** A 10 000 row list: 40 empty phones, 100 non-phones, 19 repeats of row 4's phone (all other rows valid and unique). */
function tenThousandRows(): string {
  const lines = [HEADER];
  for (let i = 0; i < 10_000; i++) {
    let phone = phoneOf(i);
    if (i % 250 === 0) phone = '';
    else if (i % 100 === 99) phone = 'not a phone';
    else if (i % 500 === 1 && i > 1) phone = phoneOf(3);
    lines.push(`${phone},First${i},Last${i},${i}`);
  }
  return lines.join('\n');
}

describeRedis('Sprint 8 campaigns, contact lists and DNC', () => {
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
    // Tenant A owns one enabled and one disabled DID and one ring group; tenant B owns its own, enabled DID and ring group.
    await asOwner(owner, fx.A.id, async (c) => {
      await c.query(
        `INSERT INTO did_numbers (id, tenant_id, tenant_slug, number, enabled, updated_at)
         VALUES ($1, $3, $4, '+15550100', true, now()), ($2, $3, $4, '+15550101', false, now())`,
        [DID_A_ON, DID_A_OFF, fx.A.id, fx.A.slug],
      );
      await c.query(`INSERT INTO ring_groups (id, tenant_id, name, updated_at) VALUES ($1, $2, 'Sales', now())`, [RING_SALES, fx.A.id]);
    });
    await asOwner(owner, fx.B.id, async (c) => {
      await c.query(`INSERT INTO did_numbers (id, tenant_id, tenant_slug, number, enabled, updated_at) VALUES ($1, $2, $3, '+15550200', true, now())`, [
        DID_B_ON,
        fx.B.id,
        fx.B.slug,
      ]);
      await c.query(`INSERT INTO ring_groups (id, tenant_id, name, updated_at) VALUES ($1, $2, 'Other', now())`, [RING_B, fx.B.id]);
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
  /** Reads as the owner inside one tenant (FORCE RLS applies to the owner too, so a bare owner read sees nothing). */
  const readAs = <T extends QueryResultRow = Record<string, unknown>>(tenantId: string, sql: string, params: unknown[] = []) =>
    asOwner(owner, tenantId, (c) => c.query<T>(sql, params));

  async function adminA(): Promise<string> {
    return login(fx.A.admin.email, '198.51.100.70');
  }

  async function createCampaign(token: string, overrides: Record<string, unknown> = {}): Promise<CampaignRecord> {
    const res = await http()
      .post('/campaigns')
      .set(auth(token))
      .send({ name: 'Spring', callerNumber: '+15550100', voicemailAudio: CAMPAIGN_VOICEMAIL_PROMPTS[0].value, ringGroupId: RING_SALES, ...overrides });
    expect(res.status, res.text).toBe(201);
    return res.body as CampaignRecord;
  }

  const upload = (token: string, campaignId: string, csv: string, mapping: unknown = MAPPING) =>
    http()
      .post(`/campaigns/${campaignId}/contacts/import?mapping=${encodeURIComponent(JSON.stringify(mapping))}`)
      .set(auth(token))
      .set('Content-Type', 'text/csv')
      .send(csv);

  it('RBAC: agents get 403 on every campaign and DNC route, supervisors read but cannot write, admins write', async () => {
    const agent = await login(fx.A.agent1.email, '198.51.100.71');
    const sup = await login(fx.A.supervisor.email, '198.51.100.72');
    const admin = await adminA();
    const campaign = await createCampaign(admin);

    expect((await http().get('/campaigns').set(auth(agent))).status).toBe(403);
    expect((await http().get(`/campaigns/${campaign.id}`).set(auth(agent))).status).toBe(403);
    expect((await http().get('/dnc').set(auth(agent))).status).toBe(403);
    expect((await http().post('/campaigns').set(auth(agent)).send({})).status).toBe(403);

    expect((await http().get('/campaigns').set(auth(sup))).status).toBe(200);
    expect((await http().get(`/campaigns/${campaign.id}`).set(auth(sup))).status).toBe(200);
    expect((await http().get('/dnc').set(auth(sup))).status).toBe(200);
    expect((await http().post('/campaigns').set(auth(sup)).send({})).status).toBe(403);
    expect((await http().patch(`/campaigns/${campaign.id}`).set(auth(sup)).send({ name: 'x' })).status).toBe(403);
    expect((await http().delete(`/campaigns/${campaign.id}`).set(auth(sup))).status).toBe(403);
    expect((await upload(sup, campaign.id, `${HEADER}\n${phoneOf(1)},a,b,1\n`)).status).toBe(403);
    expect((await http().post('/dnc').set(auth(sup)).send({ phone: '+15550199999' })).status).toBe(403);
    expect((await http().delete(`/dnc/${campaign.id}`).set(auth(sup))).status).toBe(403);
  });

  it('CRUD: an admin creates, edits and deletes a campaign; the record shows the caller DID and the ring group name', async () => {
    const admin = await adminA();
    const created = await createCampaign(admin, { name: 'Q1 outreach', pauseSeconds: 12 });
    expect(created).toMatchObject({
      name: 'Q1 outreach',
      status: 'DRAFT',
      callerNumber: '+15550100',
      pauseSeconds: 12,
      ringGroupId: RING_SALES,
      ringGroupName: 'Sales',
      contactCount: 0,
    });

    const edited = await http().patch(`/campaigns/${created.id}`).set(auth(admin)).send({ name: 'Q1 renamed', pauseSeconds: 3 });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ name: 'Q1 renamed', pauseSeconds: 3, status: 'DRAFT' });

    const list = await http().get('/campaigns').set(auth(admin));
    expect((list.body as CampaignRecord[]).map((c) => c.name)).toEqual(['Q1 renamed']);

    expect((await http().delete(`/campaigns/${created.id}`).set(auth(admin))).status).toBe(204);
    expect((await http().get(`/campaigns/${created.id}`).set(auth(admin))).status).toBe(404);
  });

  it('caller ID must be an enabled DID of the caller tenant, never a free string', async () => {
    const admin = await adminA();
    const refused = async (callerNumber: string, error: string) => {
      const res = await http()
        .post('/campaigns')
        .set(auth(admin))
        .send({ name: 'x', callerNumber, voicemailAudio: CAMPAIGN_VOICEMAIL_PROMPTS[0].value, ringGroupId: RING_SALES });
      expect(res.status, `${callerNumber}: ${res.text}`).toBe(400);
      expect(res.body).toEqual({ error });
    };
    await refused('+15550101', 'invalid_caller_id'); // A's DID, disabled
    await refused('+15559999', 'invalid_caller_id'); // not in did_numbers
    await refused('+15550200', 'invalid_caller_id'); // B's DID: invisible to A
    await refused('dialer-anything', 'bad_request'); // free text fails the DID format
    await refused('+1 555 0100', 'bad_request'); // caller IDs match the stored number exactly, no normalization
  });

  it('the ring target must be a ring group of the caller tenant, and voicemail and pause must be in range', async () => {
    const admin = await adminA();
    const bad = async (overrides: Record<string, unknown>, error: string) => {
      const res = await http()
        .post('/campaigns')
        .set(auth(admin))
        .send({ name: 'x', callerNumber: '+15550100', voicemailAudio: CAMPAIGN_VOICEMAIL_PROMPTS[0].value, ringGroupId: RING_SALES, ...overrides });
      expect(res.status, JSON.stringify(overrides)).toBe(400);
      expect(res.body.error).toBe(error);
    };
    await bad({ ringGroupId: RING_B }, 'invalid_ring_group');
    await bad({ voicemailAudio: 'tone_stream://${api(rm -rf /)}' }, 'bad_request');
    await bad({ pauseSeconds: 2 }, 'bad_request');
    await bad({ pauseSeconds: 31 }, 'bad_request');
  });

  it('status rules: RUNNING needs a ring target and a caller ID, DONE is final, configuration is locked while RUNNING', async () => {
    const admin = await adminA();
    const campaign = await createCampaign(admin);
    const set = (status: string) => http().patch(`/campaigns/${campaign.id}`).set(auth(admin)).send({ status });

    expect((await set('RUNNING')).body).toMatchObject({ status: 'RUNNING' });
    expect((await http().patch(`/campaigns/${campaign.id}`).set(auth(admin)).send({ name: 'locked' })).status).toBe(409);
    expect((await http().delete(`/campaigns/${campaign.id}`).set(auth(admin))).status).toBe(409);
    expect((await set('PAUSED')).status).toBe(200);
    expect((await set('DRAFT')).status).toBe(409);
    expect((await set('DONE')).status).toBe(200);
    expect((await set('RUNNING')).body).toEqual({ error: 'invalid_transition' });
    expect((await http().delete(`/campaigns/${campaign.id}`).set(auth(admin))).status).toBe(204);
  });

  it('a deleted ring group leaves the campaign without a target, so it cannot start (409 campaign_not_ready)', async () => {
    const admin = await adminA();
    const campaign = await createCampaign(admin);
    expect((await http().delete(`/ring-groups/${RING_SALES}`).set(auth(admin))).status).toBe(204);
    const after = await http().get(`/campaigns/${campaign.id}`).set(auth(admin));
    expect(after.body).toMatchObject({ ringGroupId: null, ringGroupName: null });
    const res = await http().patch(`/campaigns/${campaign.id}`).set(auth(admin)).send({ status: 'RUNNING' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'campaign_not_ready' });
  });

  it('tenant isolation: another tenant campaign id answers 404 for every route', async () => {
    const adminB = await login(fx.B.admin.email, '198.51.100.73');
    const adminAToken = await adminA();
    const foreign = await createCampaign(adminB, { callerNumber: '+15550200', ringGroupId: RING_B });
    expect((await http().get(`/campaigns/${foreign.id}`).set(auth(adminAToken))).status).toBe(404);
    expect((await http().patch(`/campaigns/${foreign.id}`).set(auth(adminAToken)).send({ name: 'x' })).status).toBe(404);
    expect((await http().delete(`/campaigns/${foreign.id}`).set(auth(adminAToken))).status).toBe(404);
    expect((await upload(adminAToken, foreign.id, `${HEADER}\n${phoneOf(1)},a,b,1\n`)).status).toBe(404);
    expect((await http().get('/campaigns').set(auth(adminAToken))).body).toEqual([]);
  });

  it('upload: 10 000 rows give exact per-row errors, the totals add up, and the audit row holds counts only', async () => {
    const admin = await adminA();
    const campaign = await createCampaign(admin);
    const res = await upload(admin, campaign.id, tenThousandRows());
    expect(res.status, res.text).toBe(200);
    const result = res.body as ContactImportResult;
    expect(result).toMatchObject({
      total: 10_000,
      accepted: 9_841,
      rejected: 159,
      dncSuppressed: 0,
      duplicatesInList: 19,
      alreadyInCampaign: 0,
      errorsTruncated: false,
    });
    expect(result.total).toBe(result.accepted + result.rejected + result.alreadyInCampaign);
    expect(result.errors).toHaveLength(159);
    expect(result.errors[0]).toEqual({ row: 1, reason: 'missing_phone' });
    expect(result.errors).toContainEqual({ row: 100, reason: 'invalid_phone' });
    expect(result.errors).toContainEqual({ row: 502, reason: 'duplicate_in_list' });
    // Errors carry the row number and a reason only: never a phone number or a name.
    expect(JSON.stringify(result)).not.toMatch(/\+1555|First|Last/);

    // A second identical upload adds nothing: the rows are already in the campaign.
    const again = (await upload(admin, campaign.id, tenThousandRows())).body as ContactImportResult;
    expect(again).toMatchObject({ total: 10_000, accepted: 0, alreadyInCampaign: 9_841, rejected: 159 });

    const audit = await readAs<{ action: string; counts: Record<string, number>; actor_user_id: string }>(
      fx.A.id,
      `SELECT action, counts, actor_user_id FROM audit_events WHERE tenant_id = $1 AND action = 'CONTACTS_IMPORTED' ORDER BY created_at`,
      [fx.A.id],
    );
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows[0]!.counts).toEqual({
      total: 10_000,
      accepted: 9_841,
      rejected: 159,
      dncSuppressed: 0,
      duplicatesInList: 19,
      alreadyInCampaign: 0,
    });
    expect(audit.rows[0]!.actor_user_id).toBe(fx.A.admin.id);
    expect(JSON.stringify(audit.rows)).not.toMatch(/\+1555|First|Last/);

    expect(((await http().get(`/campaigns/${campaign.id}`).set(auth(admin))).body as CampaignRecord).contactCount).toBe(9_841);
  });

  it('upload: tenant-wide and campaign DNC numbers are refused per row, and a DNC added later flags the stored contact', async () => {
    const admin = await adminA();
    const campaign = await createCampaign(admin);
    const other = await createCampaign(admin, { name: 'Other' });
    expect((await http().post('/campaigns/' + campaign.id + '/dnc').set(auth(admin)).send({ phone: '+1 (555) 000-0009' })).status).toBe(201);
    expect((await http().post('/dnc').set(auth(admin)).send({ phone: '+1 (555) 000-0001' })).status).toBe(201);

    const csv = `${HEADER}\n+15550000001,a,b,1\n+15550000009,c,d,2\n+15550000002,e,f,3\n`;
    const result = (await upload(admin, campaign.id, csv)).body as ContactImportResult;
    expect(result).toMatchObject({ total: 3, accepted: 1, rejected: 2, dncSuppressed: 2 });
    expect(result.errors).toEqual([
      { row: 1, reason: 'dnc_listed' },
      { row: 2, reason: 'dnc_listed' },
    ]);

    // The campaign list does not block the other campaign: the number is accepted there.
    const elsewhere = (await upload(admin, other.id, `${HEADER}\n+15550000009,c,d,2\n`)).body as ContactImportResult;
    expect(elsewhere.accepted).toBe(1);

    // A tenant-wide DNC added after the upload flags the stored contacts in every campaign.
    expect((await http().post('/dnc').set(auth(admin)).send({ phone: '+15550000002' })).status).toBe(201);
    expect((await http().post('/dnc').set(auth(admin)).send({ phone: '+15550000002' })).status).toBe(409);
    const flagged = await readAs(fx.A.id, `SELECT status FROM campaign_contacts WHERE tenant_id = $1 AND phone = '+15550000002'`, [fx.A.id]);
    expect(flagged.rows.map((r) => r.status)).toEqual(['SUPPRESSED_DNC']);
    const flaggedOther = await readAs(fx.A.id, `SELECT status FROM campaign_contacts WHERE tenant_id = $1 AND phone = '+15550000009'`, [fx.A.id]);
    expect(flaggedOther.rows.map((r) => r.status)).toEqual(['PENDING']);
  });

  it('upload: refuses a body over 2 MB (413), a non-CSV media type (415), unknown mapping columns (400) and a DONE campaign (409)', async () => {
    const admin = await adminA();
    const campaign = await createCampaign(admin);
    const big = await upload(admin, campaign.id, `phone\n${'0'.repeat(2 * 1024 * 1024)}`);
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ error: 'payload_too_large' });

    const wrongType = await http()
      .post(`/campaigns/${campaign.id}/contacts/import?mapping=${encodeURIComponent(JSON.stringify(MAPPING))}`)
      .set(auth(admin))
      .set('Content-Type', 'application/json')
      .send({ csv: 'phone\n+15550000001\n' });
    expect(wrongType.status).toBe(415);

    const missing = await upload(admin, campaign.id, `${HEADER}\n${phoneOf(1)},a,b,1\n`, { phone: 'mobile' });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: 'mapping_column_missing' });

    expect((await upload(admin, campaign.id, `${HEADER}\n${phoneOf(1)},a,b,1\n`, 'not-json')).status).toBe(400);

    await http().patch(`/campaigns/${campaign.id}`).set(auth(admin)).send({ status: 'DONE' });
    expect((await upload(admin, campaign.id, `${HEADER}\n${phoneOf(1)},a,b,1\n`)).status).toBe(409);
  });

  it('DNC tenant list: add (201, E.164), duplicate (409), invalid (400), remove (204); each change is audited without the number', async () => {
    const admin = await adminA();
    const added = await http().post('/dnc').set(auth(admin)).send({ phone: '+1 (555) 019-9000' });
    expect(added.status).toBe(201);
    const entry = added.body as DncEntryRecord;
    expect(entry).toMatchObject({ phone: '+15550199000', campaignId: null });
    expect((await http().post('/dnc').set(auth(admin)).send({ phone: 'call me' })).status).toBe(400);

    const list = (await http().get('/dnc').set(auth(admin))).body as DncEntryRecord[];
    expect(list.map((e) => e.phone)).toEqual(['+15550199000']);

    expect((await http().delete(`/dnc/${entry.id}`).set(auth(admin))).status).toBe(204);
    expect((await http().get('/dnc').set(auth(admin))).body).toEqual([]);

    const audit = await readAs<{ action: string; counts: Record<string, number> }>(
      fx.A.id,
      `SELECT action, counts FROM audit_events WHERE tenant_id = $1 AND action LIKE 'DNC_%' ORDER BY created_at`,
      [fx.A.id],
    );
    expect(audit.rows.map((r) => r.action)).toEqual(['DNC_ADDED', 'DNC_REMOVED']);
    expect(JSON.stringify(audit.rows)).not.toMatch(/\+1555|0199000/);
  });

  it('campaign DNC: only that campaign is restricted; the dial check (DncService) reports each block reason', async () => {
    const admin = await adminA();
    const campaign = await createCampaign(admin);
    const other = await createCampaign(admin, { name: 'Other' });
    const entry = (await http().post(`/campaigns/${campaign.id}/dnc`).set(auth(admin)).send({ phone: '+15550077777' })).body as DncEntryRecord;
    expect(entry.campaignId).toBe(campaign.id);
    await http().post('/dnc').set(auth(admin)).send({ phone: '+15550088888' });

    const { DncService } = await import('../../src/modules/campaigns/dnc.service.js');
    const dnc = app.get(DncService);
    await expect(dnc.checkDialableFor(fx.A.id,campaign.id, '+15550077777')).resolves.toEqual({ dialable: false, block: 'CAMPAIGN_DNC' });
    await expect(dnc.checkDialableFor(fx.A.id,other.id, '+15550077777')).resolves.toEqual({ dialable: true });
    await expect(dnc.checkDialableFor(fx.A.id,campaign.id, '+15550088888')).resolves.toEqual({ dialable: false, block: 'TENANT_DNC' });
    await expect(dnc.checkDialableFor(fx.A.id,other.id, '+15550088888')).resolves.toEqual({ dialable: false, block: 'TENANT_DNC' });
    await expect(dnc.checkDialableFor(fx.A.id,campaign.id, 'nonsense')).resolves.toEqual({ dialable: false, block: 'INVALID_NUMBER' });
    await expect(dnc.checkDialableFor(fx.A.id,campaign.id, '+15550011111')).resolves.toEqual({ dialable: true });

    expect((await http().get(`/campaigns/${campaign.id}/dnc`).set(auth(admin))).body).toHaveLength(1);
    expect((await http().get(`/campaigns/${other.id}/dnc`).set(auth(admin))).body).toEqual([]);
    expect((await http().delete(`/campaigns/${campaign.id}/dnc/${entry.id}`).set(auth(admin))).status).toBe(204);
    await expect(dnc.checkDialableFor(fx.A.id,campaign.id, '+15550077777')).resolves.toEqual({ dialable: true });
  });

  it('RLS: the new tables are ENABLE + FORCE with a tenant policy, azid_app sees no foreign rows, and audit_events is insert-only', async () => {
    const tables = ['campaigns', 'campaign_contacts', 'dnc_numbers', 'campaign_dnc', 'audit_events'];
    const { rows } = await owner.query<{ relname: string; rls: boolean; force: boolean }>(
      `SELECT relname, relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class WHERE relname = ANY($1::text[]) ORDER BY relname`,
      [tables],
    );
    expect(rows.map((r) => r.relname)).toEqual([...tables].sort());
    expect(rows.every((r) => r.rls && r.force)).toBe(true);
    const policies = await owner.query<{ tablename: string; qual: string; with_check: string }>(
      `SELECT tablename, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1::text[])`,
      [tables],
    );
    expect(policies.rows.map((p) => p.tablename).sort()).toEqual([...tables].sort());
    for (const p of policies.rows) {
      expect(p.qual).toMatch(/app_current_tenant_id\(\)/);
      expect(p.with_check).toMatch(/app_current_tenant_id\(\)/);
    }

    const adminAToken = await adminA();
    const campaign = await createCampaign(adminAToken);
    await upload(adminAToken, campaign.id, `${HEADER}\n${phoneOf(1)},a,b,1\n`);
    await http().post(`/campaigns/${campaign.id}/dnc`).set(auth(adminAToken)).send({ phone: '+15550066666' });

    const appDb = appPool();
    try {
      for (const t of ['campaigns', 'campaign_contacts', 'dnc_numbers', 'campaign_dnc', 'audit_events']) {
        const client = await appDb.connect();
        try {
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [fx.B.id]);
          const seen = await client.query(`SELECT count(*)::int AS n FROM ${t}`);
          expect(seen.rows[0].n, `${t} leaks rows of tenant A to tenant B`).toBe(0);
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
      }

      const client = await appDb.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [fx.A.id]);
        await expect(client.query(`UPDATE audit_events SET action = 'X'`)).rejects.toThrow(/permission denied/i);
        await client.query('ROLLBACK').catch(() => undefined);
      } finally {
        client.release();
      }
      const client2 = await appDb.connect();
      try {
        await client2.query('BEGIN');
        await client2.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [fx.A.id]);
        await expect(client2.query('DELETE FROM audit_events')).rejects.toThrow(/permission denied/i);
        await client2.query('ROLLBACK').catch(() => undefined);
      } finally {
        client2.release();
      }
    } finally {
      await appDb.end();
    }
  });
});
