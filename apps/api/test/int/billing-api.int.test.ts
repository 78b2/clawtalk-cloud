// Sprint 9 (task 9.5, vault 31): GET /billing/balance, /billing/usage, /billing/invoices. ADMIN and above only, tenant
// scoped by the verified token, dates validated, and the spend-cap flag the telephony guard will later read.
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

describeDb('9 billing read API: RBAC, tenant isolation, date validation, spend-cap flag', () => {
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

  /** Tenant A: cap 100 minor units, two 60 s calls at 60 cents/min (60 each) and one unanswered B-leg. Tenant B: small usage. */
  async function seedUsage(): Promise<void> {
    const { RatingService } = await import('../../src/modules/billing/rating.service.js');
    const rating = app.get(RatingService);
    await insertPlan(owner, fx.A.id, { incrementSec: 1, spendCapMinor: 100n });
    await insertRates(owner, fx.A.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 60_000, effectiveFrom: '2026-01-01' }]);
    const call = { leg: 'A' as const, sipUser: `${fx.A.slug}-1001`, callerNumber: '1001', destinationNumber: '+442071234567', billsec: 60 };
    await insertCdr(owner, fx.A.id, { ...call, startedAt: NOV_15 });
    await insertCdr(owner, fx.A.id, { ...call, startedAt: new Date(NOV_15.getTime() + 60_000) });
    await insertCdr(owner, fx.A.id, { ...call, leg: 'B', startedAt: new Date(NOV_15.getTime() + 120_000) });
    await rating.rateNewCdrs(fx.A.id);

    await insertPlan(owner, fx.B.id, { incrementSec: 1 });
    await insertRates(owner, fx.B.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 6000, effectiveFrom: '2026-01-01' }]);
    await insertCdr(owner, fx.B.id, { ...call, sipUser: `${fx.B.slug}-1001`, billsec: 10, startedAt: NOV_15 });
    await rating.rateNewCdrs(fx.B.id);
  }

  it('ADMIN and SUPER_ADMIN read balance, usage and invoices of their own tenant', async () => {
    await seedUsage();
    const { InvoiceService } = await import('../../src/modules/billing/invoice.service.js');
    await app.get(InvoiceService).issueInvoice(fx.A.id, { from: '2026-11-01', to: '2026-11-30' });

    for (const [user, role] of [
      [fx.A.admin, 'ADMIN'],
      [fx.A.superAdmin, 'SUPER_ADMIN'],
    ] as const) {
      const token = await bearer(user, fx.A.id, role);
      const balance = await http().get('/billing/balance').set('Authorization', `Bearer ${token}`);
      expect(balance.status).toBe(200);
      expect(balance.body).toEqual({
        currency: 'USD',
        owedMinor: 120,
        paidMinor: 0,
        revenueMinor: 120,
        spendCapMinor: 100,
        outboundAllowed: false,
      });

      const usage = await http().get('/billing/usage?from=2026-11-01&to=2026-11-30').set('Authorization', `Bearer ${token}`);
      expect(usage.status).toBe(200);
      expect(usage.body).toMatchObject({ from: '2026-11-01', to: '2026-11-30', currency: 'USD', totalMinor: 120, count: 3 });
      expect(usage.body.lines).toHaveLength(3);

      const invoices = await http().get('/billing/invoices').set('Authorization', `Bearer ${token}`);
      expect(invoices.status).toBe(200);
      expect(invoices.body).toHaveLength(1);
      expect(invoices.body[0]).toMatchObject({ number: 'INV-000001', currency: 'USD', totalMinor: 120, lineCount: 2 });
    }
  });

  it('AGENT and SUPERVISOR get 403 on all three billing endpoints', async () => {
    await seedUsage();
    for (const [user, role] of [
      [fx.A.agent1, 'AGENT'],
      [fx.A.supervisor, 'SUPERVISOR'],
    ] as const) {
      const token = await bearer(user, fx.A.id, role);
      for (const path of ['/billing/balance', '/billing/usage?from=2026-11-01&to=2026-11-30', '/billing/invoices']) {
        const res = await http().get(path).set('Authorization', `Bearer ${token}`);
        expect(res.status, `${role} ${path}`).toBe(403);
      }
    }
  });

  it('no token or a forged token gets 401', async () => {
    await seedUsage();
    expect((await http().get('/billing/balance')).status).toBe(401);
    const forged = mint.wrongSecret(baseClaims({ sub: fx.A.admin.id, tenantId: fx.A.id, role: 'ADMIN' }));
    expect((await http().get('/billing/balance').set('Authorization', `Bearer ${forged}`)).status).toBe(401);
  });

  it('tenant isolation: tenant B\'s admin sees only tenant B\'s balance, usage and invoices', async () => {
    await seedUsage();
    const { InvoiceService } = await import('../../src/modules/billing/invoice.service.js');
    await app.get(InvoiceService).issueInvoice(fx.A.id, { from: '2026-11-01', to: '2026-11-30' });
    const token = await bearer(fx.B.admin, fx.B.id, 'ADMIN');

    const balance = await http().get('/billing/balance').set('Authorization', `Bearer ${token}`);
    expect(balance.body).toMatchObject({ currency: 'USD', owedMinor: 1, spendCapMinor: null, outboundAllowed: true });

    const usage = await http().get('/billing/usage?from=2026-11-01&to=2026-11-30').set('Authorization', `Bearer ${token}`);
    expect(usage.body).toMatchObject({ totalMinor: 1, count: 1 });

    const invoices = await http().get('/billing/invoices').set('Authorization', `Bearer ${token}`);
    expect(invoices.body).toEqual([]);
  });

  it('rejects malformed, impossible or overlong date ranges with 400', async () => {
    await seedUsage();
    const token = await bearer(fx.A.admin, fx.A.id, 'ADMIN');
    for (const qs of [
      '',
      '?from=2026-11-01',
      '?from=2026-13-01&to=2026-12-01',
      '?from=2026-11-30&to=2026-11-01',
      '?from=2025-01-01&to=2026-11-30',
      '?from=yesterday&to=today',
    ]) {
      const res = await http().get(`/billing/usage${qs}`).set('Authorization', `Bearer ${token}`);
      expect(res.status, qs).toBe(400);
    }
  });
});
