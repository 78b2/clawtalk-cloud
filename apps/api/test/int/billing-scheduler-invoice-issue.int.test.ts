// Sprint 12 (vault 38): POST /billing/invoices/issue. ADMIN and above, tenant scoped by the verified token. The endpoint rates
// pending CDRs first, then issues the period through the existing immutable invoice rules: each usage line is invoiced once,
// and a repeated call for the same period issues nothing new.
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { seedAuthFixtures, insertLiveSession, type AuthFixtures } from '../helpers/auth-fixtures.js';
import { insertCdr, insertPlan, insertRates } from '../helpers/billing-fixtures.js';
import { ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { applyApiTestEnv, describeDb } from '../helpers/env.js';
import { baseClaims, mint } from '../helpers/jwt.js';

const NOV_15 = new Date('2026-11-15T10:00:00Z');
const PERIOD = { from: '2026-11-01', to: '2026-11-30' };

describeDb('12 invoice issue endpoint: RBAC, tenant isolation, period validation, rating first', () => {
  let owner: PgPool;
  let app: INestApplication;
  let fx: AuthFixtures;

  beforeAll(async () => {
    owner = ownerPool();
    applyApiTestEnv({});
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
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
  });

  const http = () => request(app.getHttpServer());

  async function bearer(user: { id: string }, tenantId: string, role: string): Promise<string> {
    const sid = await insertLiveSession(owner, tenantId, user.id);
    return mint.valid(baseClaims({ sub: user.id, tenantId, sid, role }));
  }

  /** Tenant A: two 60 s calls at 60 units/min, billed 60 each. CDRs are NOT rated beforehand: the endpoint must rate them. */
  async function seedUnratedUsage(): Promise<void> {
    await insertPlan(owner, fx.A.id, { incrementSec: 1 });
    await insertRates(owner, fx.A.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 60_000, effectiveFrom: '2026-01-01' }]);
    const call = { leg: 'A' as const, sipUser: `${fx.A.slug}-1001`, callerNumber: '1001', destinationNumber: '+442071234567', billsec: 60 };
    await insertCdr(owner, fx.A.id, { ...call, startedAt: NOV_15 });
    await insertCdr(owner, fx.A.id, { ...call, startedAt: new Date(NOV_15.getTime() + 60_000) });
  }

  it('an ADMIN issues the period: the pending CDRs are rated first, the invoice is numbered INV-000001, and a repeat issues nothing', async () => {
    await seedUnratedUsage();
    const token = await bearer(fx.A.admin, fx.A.id, 'ADMIN');

    const first = await http().post('/billing/invoices/issue').set('Authorization', `Bearer ${token}`).send(PERIOD);
    expect(first.status).toBe(200);
    expect(first.body.invoice).toMatchObject({
      number: 'INV-000001',
      currency: 'USD',
      totalMinor: 120,
      lineCount: 2,
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
    });

    const second = await http().post('/billing/invoices/issue').set('Authorization', `Bearer ${token}`).send(PERIOD);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ invoice: null });

    const listed = await http().get('/billing/invoices').set('Authorization', `Bearer ${token}`);
    expect(listed.body).toHaveLength(1);
  });

  it('SUPER_ADMIN may issue; AGENT and SUPERVISOR get 403; no token gets 401', async () => {
    await seedUnratedUsage();
    const superToken = await bearer(fx.A.superAdmin, fx.A.id, 'SUPER_ADMIN');
    expect((await http().post('/billing/invoices/issue').set('Authorization', `Bearer ${superToken}`).send(PERIOD)).status).toBe(200);

    for (const [user, role] of [
      [fx.A.agent1, 'AGENT'],
      [fx.A.supervisor, 'SUPERVISOR'],
    ] as const) {
      const token = await bearer(user, fx.A.id, role);
      const res = await http().post('/billing/invoices/issue').set('Authorization', `Bearer ${token}`).send(PERIOD);
      expect(res.status, role).toBe(403);
    }
    expect((await http().post('/billing/invoices/issue').send(PERIOD)).status).toBe(401);
  });

  it('a malformed, reversed, impossible or overlong period is refused with 400 and issues nothing', async () => {
    await seedUnratedUsage();
    const token = await bearer(fx.A.admin, fx.A.id, 'ADMIN');
    for (const body of [
      {},
      { from: '2026-11-01' },
      { from: '2026-11-30', to: '2026-11-01' },
      { from: '2026-13-01', to: '2026-12-01' },
      { from: '2025-01-01', to: '2026-11-30' },
      { from: 'yesterday', to: 'today' },
    ]) {
      const res = await http().post('/billing/invoices/issue').set('Authorization', `Bearer ${token}`).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const listed = await http().get('/billing/invoices').set('Authorization', `Bearer ${token}`);
    expect(listed.body).toEqual([]);
  });

  it('tenant isolation: tenant B issues only its own usage, numbered from INV-000001 for B, and A is untouched', async () => {
    await seedUnratedUsage();
    const aToken = await bearer(fx.A.admin, fx.A.id, 'ADMIN');
    await http().post('/billing/invoices/issue').set('Authorization', `Bearer ${aToken}`).send(PERIOD);

    await insertPlan(owner, fx.B.id, { incrementSec: 1 });
    await insertRates(owner, fx.B.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 6000, effectiveFrom: '2026-01-01' }]);
    await insertCdr(owner, fx.B.id, {
      leg: 'A',
      sipUser: `${fx.B.slug}-1001`,
      callerNumber: '1001',
      destinationNumber: '+442071234567',
      billsec: 10,
      startedAt: NOV_15,
    });
    const bToken = await bearer(fx.B.admin, fx.B.id, 'ADMIN');
    const res = await http().post('/billing/invoices/issue').set('Authorization', `Bearer ${bToken}`).send(PERIOD);

    expect(res.status).toBe(200);
    expect(res.body.invoice).toMatchObject({ number: 'INV-000001', totalMinor: 1, lineCount: 1 });
    const bList = await http().get('/billing/invoices').set('Authorization', `Bearer ${bToken}`);
    expect(bList.body).toHaveLength(1);
  });
});
