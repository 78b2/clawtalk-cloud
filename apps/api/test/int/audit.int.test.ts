// Spec 39 (Sprint 12 audit trail): the closed action list in PostgreSQL matches the shared contract, audit_events is
// append-only for the runtime role and for the owner (trigger), GET /audit is Admin-only, tenant-scoped and paginated,
// and an audited change carries the request id it was sent with and a keyed IP hash (never the address or a number).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AUDIT_ACTIONS } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { seedAuthFixtures, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { appPool, asOwner, expectSqlState, ownerPool, resetDb, type PgClient, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };

interface AuditRow {
  id: string;
  action: string;
  actorUserId: string | null;
  targetType: string;
  targetId: string | null;
  counts: Record<string, number>;
  requestId: string | null;
  createdAt: string;
}

describeRedis('Sprint 12 audit trail (spec 39)', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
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
  });

  async function login(email: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .set({ ...CSRF, 'x-forwarded-for': `198.51.100.${(ip++ % 200) + 1}` })
      .send({ email, password: fx.password });
    expect(res.status, res.text).toBe(200);
    return (res.body as { accessToken: string }).accessToken;
  }

  /** Inserts audit rows as the owner inside one tenant, with distinct timestamps (newest is last). */
  async function seedAudit(tenantId: string, rows: Array<{ action: string; targetType?: string; at: string }>): Promise<string[]> {
    return asOwner(owner, tenantId, async (c) => {
      const ids: string[] = [];
      for (const r of rows) {
        const id = randomUUID();
        ids.push(id);
        await c.query(
          `INSERT INTO audit_events (id, tenant_id, actor_user_id, action, entity_type, entity_id, counts, created_at)
           VALUES ($1, $2, NULL, $3, $4, NULL, '{}', $5)`,
          [id, tenantId, r.action, r.targetType ?? 'user', r.at],
        );
      }
      return ids;
    });
  }

  /** Runs one statement as the runtime role (azid_app) inside a rolled-back transaction with the tenant set. */
  async function asApp(tenantId: string, sql: string): Promise<unknown> {
    const pool = appPool(1);
    const client: PgClient = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
      const res = await client.query(sql);
      await client.query('ROLLBACK');
      return res.rows;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
      await pool.end();
    }
  }

  it('the closed action list in PostgreSQL is exactly the shared contract', async () => {
    const { rows } = await owner.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'audit_events_action_closed'`,
    );
    expect(rows).toHaveLength(1);
    for (const action of AUDIT_ACTIONS) expect(rows[0]!.def).toContain(`'${action}'`);
    expect(rows[0]!.def.match(/'[A-Z_]+'/g)).toHaveLength(AUDIT_ACTIONS.length);
  });

  it('the runtime role cannot UPDATE or DELETE an audit row, and the owner is stopped by the append-only trigger', async () => {
    await seedAudit(fx.A.id, [{ action: 'DNC_ADDED', at: '2026-12-04T10:00:00Z' }]);

    await expectSqlState(asApp(fx.A.id, `UPDATE audit_events SET action = 'DNC_REMOVED'`), '42501');
    await expectSqlState(asApp(fx.A.id, `DELETE FROM audit_events`), '42501');

    await expect(
      asOwner(owner, fx.A.id, (c) => c.query(`UPDATE audit_events SET action = 'DNC_REMOVED'`)),
    ).rejects.toThrow(/append-only/);
    await expect(asOwner(owner, fx.A.id, (c) => c.query(`DELETE FROM audit_events`))).rejects.toThrow(/append-only/);

    // FORCE RLS applies to the owner too, so the count runs inside tenant A's context.
    const { rows } = await asOwner(owner, fx.A.id, (c) => c.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_events`));
    expect(rows[0]!.n).toBe(1);
  });

  it('GET /audit is Admin only: anonymous 401, agent 403, supervisor 403, admin 200', async () => {
    await seedAudit(fx.A.id, [{ action: 'DNC_ADDED', at: '2026-12-04T10:00:00Z' }]);
    const admin = await login(fx.A.admin.email);
    const supervisor = await login(fx.A.supervisor.email);
    const agent = await login(fx.A.agent1.email);

    expect((await request(app.getHttpServer()).get('/audit')).status).toBe(401);
    expect((await request(app.getHttpServer()).get('/audit').set('Authorization', `Bearer ${agent}`)).status).toBe(403);
    expect((await request(app.getHttpServer()).get('/audit').set('Authorization', `Bearer ${supervisor}`)).status).toBe(403);
    const ok = await request(app.getHttpServer()).get('/audit').set('Authorization', `Bearer ${admin}`);
    expect(ok.status, ok.text).toBe(200);
    expect((ok.body as { items: AuditRow[] }).items).toHaveLength(1);
  });

  it('is tenant-scoped: an Admin of A never sees a row of B, and the answer does not reveal that B has rows', async () => {
    await seedAudit(fx.B.id, [{ action: 'FLOW_SAVED', targetType: 'call_flow', at: '2026-12-04T10:00:00Z' }]);
    const adminA = await login(fx.A.admin.email);

    const res = await request(app.getHttpServer()).get('/audit').set('Authorization', `Bearer ${adminA}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], nextCursor: null });
    expect(JSON.stringify(res.body)).not.toContain(fx.B.id);
  });

  it('pages newest first with an opaque cursor: no row repeats or is lost, and a tampered cursor is refused', async () => {
    const ids = await seedAudit(
      fx.A.id,
      ['2026-12-04T10:00:00Z', '2026-12-04T10:00:01Z', '2026-12-04T10:00:02Z', '2026-12-04T10:00:03Z', '2026-12-04T10:00:04Z'].map(
        (at) => ({ action: 'DNC_ADDED', at }),
      ),
    );
    const admin = await login(fx.A.admin.email);
    const get = (qs: string) => request(app.getHttpServer()).get(`/audit${qs}`).set('Authorization', `Bearer ${admin}`);

    const first = await get('?limit=2');
    expect(first.status, first.text).toBe(200);
    const page1 = first.body as { items: AuditRow[]; nextCursor: string | null };
    expect(page1.items.map((r) => r.id)).toEqual([ids[4], ids[3]]);
    expect(page1.nextCursor).not.toBeNull();

    const second = await get(`?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`);
    const page2 = second.body as { items: AuditRow[]; nextCursor: string | null };
    expect(page2.items.map((r) => r.id)).toEqual([ids[2], ids[1]]);

    const third = await get(`?limit=2&cursor=${encodeURIComponent(page2.nextCursor!)}`);
    const page3 = third.body as { items: AuditRow[]; nextCursor: string | null };
    expect(page3.items.map((r) => r.id)).toEqual([ids[0]]);
    expect(page3.nextCursor).toBeNull();

    expect((await get('?cursor=garbage!!')).status).toBe(400);
    expect((await get('?limit=500')).status).toBe(400);
  });

  it('a DNC change writes one audit row with the request id it was sent with, a keyed IP hash and no phone number', async () => {
    const admin = await login(fx.A.admin.email);
    const requestId = 'req-audit-0001';
    const res = await request(app.getHttpServer())
      .post('/dnc')
      .set({ ...CSRF, Authorization: `Bearer ${admin}`, 'x-request-id': requestId, 'x-forwarded-for': '198.51.100.77' })
      .send({ phone: '+15550123456' });
    expect(res.status, res.text).toBe(201);
    expect(res.headers['x-request-id']).toBe(requestId);

    const audit = await request(app.getHttpServer()).get('/audit').set('Authorization', `Bearer ${admin}`);
    const items = (audit.body as { items: AuditRow[] }).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ action: 'DNC_ADDED', targetType: 'dnc_number', requestId, counts: { added: 1 } });
    expect(JSON.stringify(audit.body)).not.toMatch(/15550123456|198\.51\.100\.77/);

    const { rows } = await asOwner(owner, fx.A.id, (c) =>
      c.query<{ ip_hash: string | null }>(`SELECT ip_hash FROM audit_events WHERE request_id = $1`, [requestId]),
    );
    expect(rows[0]!.ip_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
