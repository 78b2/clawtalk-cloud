// Sprint 9 (tasks 9.1-9.5 scope, vault 31): rating runs once per CDR, longest-prefix and increment rounding end to end,
// ledger balance from entries over random usage, invoices per tenant and period, spend cap, and a payment adapter
// whose only implementation in tests is the in-memory double. Services are built directly (no HTTP), as the owner of
// the RLS context is the explicit `withTenant` call.
import type { TenantId } from '../../src/database/tenant-id.js';
import { PrismaService } from '../../src/database/prisma.service.js';
import { BillingService } from '../../src/modules/billing/billing.service.js';
import { DisabledPaymentAdapter, PaymentProviderNotConfiguredError, type PaymentAdapter } from '../../src/modules/billing/payment-adapter.js';
import { RatingService } from '../../src/modules/billing/rating.service.js';
import { InvoiceService } from '../../src/modules/billing/invoice.service.js';
import { SpendCapReachedError } from '../../src/modules/billing/spend-cap.js';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { insertCdr, insertPlan, insertRates } from '../helpers/billing-fixtures.js';
import { asOwner, ownerPool, resetDb, seedTenants, type PgPool, type Seed } from '../helpers/db.js';
import { describeDb, TEST_DATABASE_URL } from '../helpers/env.js';
import { InMemoryPaymentAdapter } from '../helpers/in-memory-payment-adapter.js';

const NOV_15 = new Date('2026-11-15T10:00:00Z');
const outboundCall = (destination: string, billsec: number, startedAt = NOV_15) => ({
  leg: 'A' as const,
  sipUser: 'tenanta-1001',
  callerNumber: '1001',
  destinationNumber: destination,
  startedAt,
  billsec,
});

describeDb('9 billing engine: rating, ledger, invoices, spend cap, payments', () => {
  let owner: PgPool;
  let prisma: PrismaService;
  let seed: Seed;
  let rating: RatingService;
  let invoices: InvoiceService;
  let adapter: InMemoryPaymentAdapter;
  let billing: BillingService;

  beforeAll(async () => {
    owner = ownerPool();
    prisma = new PrismaService({ connectionString: TEST_DATABASE_URL });
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    await owner?.end();
  });
  beforeEach(async () => {
    await resetDb(owner);
    seed = await seedTenants(owner);
    rating = new RatingService(prisma);
    invoices = new InvoiceService(prisma);
    adapter = new InMemoryPaymentAdapter();
    billing = new BillingService(prisma, adapter);
  });

  const A = () => seed.A.id;
  const B = () => seed.B.id;

  async function usageRows(tenantId: TenantId) {
    return prisma.withTenant(tenantId, (tx) =>
      tx.usageLine.findMany({ orderBy: [{ startedAt: 'asc' }, { id: 'asc' }] }),
    );
  }

  it('rates each CDR exactly once: a second run creates nothing, and B-legs are recorded but never charged', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }]);
    await insertCdr(owner, seed.A.id, outboundCall('+442071234567', 47));
    await insertCdr(owner, seed.A.id, outboundCall('+442071234567', 60));
    await insertCdr(owner, seed.A.id, { ...outboundCall('+442071234567', 60), leg: 'B' });

    const first = await rating.rateNewCdrs(A());
    expect(first).toEqual({ created: 3, noPlan: false });
    const second = await rating.rateNewCdrs(A());
    expect(second).toEqual({ created: 0, noPlan: false });

    const lines = await usageRows(A());
    expect(lines).toHaveLength(3);
    expect(lines.filter((l) => l.ratingStatus === 'NOT_BILLABLE')).toHaveLength(1);
    const amounts = lines.map((l) => Number(l.amountMinor));
    expect(amounts.sort((x, y) => x - y)).toEqual([0, 3, 4]); // 47 s -> 47 s billed: 2.82 -> 3; 60 s: 3.6 -> 4
  });

  it('longest-prefix rating end to end over overlapping prefixes', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, [
      { direction: 'OUTBOUND', prefix: '1', rateMillicentsPerMin: 1000, effectiveFrom: '2026-01-01' },
      { direction: 'OUTBOUND', prefix: '1415', rateMillicentsPerMin: 3000, effectiveFrom: '2026-01-01' },
      { direction: 'OUTBOUND', prefix: '14155', rateMillicentsPerMin: 2500, effectiveFrom: '2026-01-01' },
    ]);
    await insertCdr(owner, seed.A.id, outboundCall('+14155550100', 60));
    await insertCdr(owner, seed.A.id, outboundCall('+14151234567', 60));
    await insertCdr(owner, seed.A.id, outboundCall('+12025550100', 60));
    await rating.rateNewCdrs(A());

    const rates = (await usageRows(A())).map((l) => [l.ratedNumber, l.rateMillicentsPerMin]).sort();
    expect(rates).toEqual([
      ['12025550100', 1000],
      ['14151234567', 3000],
      ['14155550100', 2500],
    ]);
  });

  it('rounds billable seconds to the tenant increment (1, 6 or 60 s) before pricing', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertPlan(owner, seed.B.id, { incrementSec: 60 });
    const rate = [{ direction: 'OUTBOUND' as const, prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }];
    await insertRates(owner, seed.A.id, rate);
    await insertRates(owner, seed.B.id, rate);
    await insertCdr(owner, seed.A.id, outboundCall('+442071234567', 47));
    await insertCdr(owner, seed.B.id, outboundCall('+442071234567', 47));
    await rating.rateNewCdrs(A());
    await rating.rateNewCdrs(B());

    const [a] = await usageRows(A());
    const [b] = await usageRows(B());
    expect(a!.billedSec).toBe(47);
    expect(Number(a!.amountMinor)).toBe(3); // ceil(47 * 3600 / 60000) = ceil(2.82)
    expect(b!.billedSec).toBe(60);
    expect(Number(b!.amountMinor)).toBe(4); // ceil(60 * 3600 / 60000) = 3.6 -> 4
  });

  it('a tenant without a rate plan keeps its CDRs unrated, and rating them later is not a duplicate', async () => {
    await insertCdr(owner, seed.B.id, outboundCall('+442071234567', 30));
    expect(await rating.rateNewCdrs(B())).toEqual({ created: 0, noPlan: true });
    expect(await usageRows(B())).toHaveLength(0);

    await insertPlan(owner, seed.B.id, { incrementSec: 1 });
    await insertRates(owner, seed.B.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 1200, effectiveFrom: '2026-01-01' }]);
    expect(await rating.rateNewCdrs(B())).toEqual({ created: 1, noPlan: false });
    expect(await rating.rateNewCdrs(B())).toEqual({ created: 0, noPlan: false });
  });

  it('a billable call with no matching rate is recorded as NO_RATE and charges nothing', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }]);
    await insertCdr(owner, seed.A.id, outboundCall('+81312345678', 120));
    await rating.rateNewCdrs(A());
    const [line] = await usageRows(A());
    expect(line!.ratingStatus).toBe('NO_RATE');
    expect(Number(line!.amountMinor)).toBe(0);
    expect(await billing.getBalance(A())).toMatchObject({ owedMinor: 0, revenueMinor: 0 });
  });

  it('random usage sets: every journal balances and the receivable equals the sum of the rated lines', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 6 });
    await insertRates(owner, seed.A.id, [
      { direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' },
      { direction: 'OUTBOUND', prefix: '1', rateMillicentsPerMin: 1210, effectiveFrom: '2026-01-01' },
      { direction: 'OUTBOUND', prefix: '86', rateMillicentsPerMin: 2517, effectiveFrom: '2026-01-01' },
      { direction: 'INBOUND', prefix: '33', rateMillicentsPerMin: 4000, effectiveFrom: '2026-01-01' },
    ]);
    const destinations = ['+442071234567', '+14155550100', '+8613800138000', '+999123456789', '1002'];
    // Deterministic pseudo-random usage (seeded), so a failure can be replayed.
    let s = 20261203;
    const rnd = () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
    for (let i = 0; i < 60; i++) {
      const dest = destinations[Math.floor(rnd() * destinations.length)]!;
      const billsec = Math.floor(rnd() * 900);
      const leg = rnd() < 0.2 ? ('B' as const) : ('A' as const);
      const startedAt = new Date(NOV_15.getTime() + i * 60_000);
      await insertCdr(owner, seed.A.id, { ...outboundCall(dest, billsec, startedAt), leg });
    }
    // One inbound call from a PSTN caller.
    await insertCdr(owner, seed.A.id, {
      leg: 'A',
      sipUser: null,
      callerNumber: '+33123456789',
      destinationNumber: '+14155550100',
      startedAt: NOV_15,
      billsec: 90,
    });

    const created = await rating.rateNewCdrs(A(), 7);
    expect(created.created).toBe(61);
    expect((await rating.rateNewCdrs(A(), 7)).created).toBe(0);

    const lines = await usageRows(A());
    const charged = lines.reduce((s, l) => s + l.amountMinor, 0n);
    for (const l of lines) {
      const expected = BigInt(Math.ceil((l.billedSec * (l.rateMillicentsPerMin ?? 0)) / 60000));
      expect(l.amountMinor, `line ${l.id}`).toBe(expected);
      expect(l.billedSec % 6, `line ${l.id} increment`).toBe(0);
    }

    const journals = await prisma.withTenant(A(), (tx) =>
      tx.$queryRaw<Array<{ net: string }>>`SELECT COALESCE(SUM(CASE WHEN side = 'DEBIT' THEN amount_minor ELSE -amount_minor END), 0)::text AS net
                                             FROM ledger_entries GROUP BY journal_id`,
    );
    expect(journals.length).toBeGreaterThan(0);
    expect(journals.every((j) => j.net === '0')).toBe(true);

    const balance = await billing.getBalance(A());
    expect(BigInt(balance.owedMinor)).toBe(charged);
    expect(BigInt(balance.revenueMinor)).toBe(charged);
  });

  it('rating one tenant never touches another tenant\'s CDRs', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertPlan(owner, seed.B.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }]);
    await insertRates(owner, seed.B.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }]);
    await insertCdr(owner, seed.B.id, outboundCall('+442071234567', 60));
    expect(await rating.rateNewCdrs(A())).toEqual({ created: 0, noPlan: false });
    expect(await usageRows(B())).toHaveLength(0);
  });

  it('invoices: a per-tenant number sequence, each usage line invoiced once, totals equal the lines', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertPlan(owner, seed.B.id, { incrementSec: 1 });
    const rate = [{ direction: 'OUTBOUND' as const, prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }];
    await insertRates(owner, seed.A.id, rate);
    await insertRates(owner, seed.B.id, rate);
    await insertCdr(owner, seed.A.id, outboundCall('+442071234567', 60, new Date('2026-11-02T09:00:00Z')));
    await insertCdr(owner, seed.A.id, outboundCall('+442071234567', 120, new Date('2026-11-20T09:00:00Z')));
    await insertCdr(owner, seed.A.id, outboundCall('+442071234567', 60, new Date('2026-12-02T09:00:00Z')));
    await insertCdr(owner, seed.B.id, outboundCall('+442071234567', 60, new Date('2026-11-05T09:00:00Z')));
    await rating.rateNewCdrs(A());
    await rating.rateNewCdrs(B());

    const first = await invoices.issueInvoice(A(), { from: '2026-11-01', to: '2026-11-30' });
    expect(first).not.toBeNull();
    expect(first!.number).toBe('INV-000001');
    expect(first!.lineCount).toBe(2);
    // Rate 3600 millicents/min (3.6 cents/min), increment 1 s: 60 s -> ceil(3.6) = 4; 120 s -> ceil(7.2) = 8.
    expect(first!.totalMinor).toBe(4 + 8);
    expect(await invoices.issueInvoice(A(), { from: '2026-11-01', to: '2026-11-30' })).toBeNull();

    const bFirst = await invoices.issueInvoice(B(), { from: '2026-11-01', to: '2026-11-30' });
    expect(bFirst!.number).toBe('INV-000001');

    await insertCdr(owner, seed.A.id, outboundCall('+442071234567', 60, new Date('2026-11-28T09:00:00Z')));
    await rating.rateNewCdrs(A());
    const second = await invoices.issueInvoice(A(), { from: '2026-11-01', to: '2026-11-30' });
    expect(second!.number).toBe('INV-000002');
    expect(second!.lineCount).toBe(1);

    const list = await billing.listInvoices(A());
    expect(list.map((i) => i.number)).toEqual(['INV-000002', 'INV-000001']);
    const sumOfLines = await prisma.withTenant(A(), (tx) =>
      tx.invoiceLine.aggregate({ _sum: { amountMinor: true }, _count: { _all: true }, where: { invoiceId: first!.id } }),
    );
    expect(Number(sumOfLines._sum.amountMinor)).toBe(first!.totalMinor);
    expect(sumOfLines._count._all).toBe(first!.lineCount);
  });

  it('spend cap: OUTBOUND is refused once the amount owed reaches the cap, and only for that tenant', async () => {
    // 60 s at 60 000 millicents/min (60 cents/min) is exactly 60 minor units per call.
    await insertPlan(owner, seed.A.id, { incrementSec: 1, spendCapMinor: 100n });
    await insertPlan(owner, seed.B.id, { incrementSec: 1 });
    const rate = [{ direction: 'OUTBOUND' as const, prefix: '44', rateMillicentsPerMin: 60_000, effectiveFrom: '2026-01-01' }];
    await insertRates(owner, seed.A.id, rate);
    await insertRates(owner, seed.B.id, rate);

    await insertCdr(owner, seed.A.id, outboundCall('+442071234567', 60));
    await rating.rateNewCdrs(A());
    await expect(billing.assertCanPlaceOutbound(A())).resolves.toBeUndefined(); // 60 < 100
    expect(await billing.getBalance(A())).toMatchObject({ spendCapMinor: 100, outboundAllowed: true });

    await insertCdr(owner, seed.A.id, outboundCall('+442071234567', 60));
    await rating.rateNewCdrs(A());
    await expect(billing.assertCanPlaceOutbound(A())).rejects.toBeInstanceOf(SpendCapReachedError);
    expect(await billing.getBalance(A())).toMatchObject({ owedMinor: 120, spendCapMinor: 100, outboundAllowed: false });

    // Tenant B has no cap, and tenant A's state never leaks into it.
    await expect(billing.assertCanPlaceOutbound(B())).resolves.toBeUndefined();

    // A collected payment lowers the amount owed, and outbound is allowed again.
    expect(await billing.collectPayment(A(), { amountMinor: 60n, idempotencyKey: 'pay-1' })).toEqual({
      status: 'SUCCEEDED',
      providerRef: 'mem_1',
    });
    await expect(billing.assertCanPlaceOutbound(A())).resolves.toBeUndefined();
    expect(await billing.getBalance(A())).toMatchObject({ owedMinor: 60, paidMinor: 60, outboundAllowed: true });
    expect(adapter.requests).toEqual([{ tenantId: seed.A.id, amountMinor: 60n, currency: 'USD', idempotencyKey: 'pay-1' }]);
  });

  it('a zero spend cap blocks outbound from the first call, before anything is owed', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1, spendCapMinor: 0n });
    await expect(billing.assertCanPlaceOutbound(A())).rejects.toBeInstanceOf(SpendCapReachedError);
  });

  it('without a configured payment provider nothing is charged and no ledger entry is written', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    const safe = new BillingService(prisma, new DisabledPaymentAdapter());
    await expect(safe.collectPayment(A(), { amountMinor: 500n, idempotencyKey: 'x' })).rejects.toBeInstanceOf(
      PaymentProviderNotConfiguredError,
    );
    // Counted inside the tenant context, so an entry written for tenant A would be seen (RLS hides rows otherwise).
    const { rows } = await asOwner(owner, seed.A.id, (c) => c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ledger_entries`));
    expect(rows[0]!.n).toBe(0);
  });

  it('a declined payment writes nothing to the ledger', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    adapter.declineNext = true;
    expect(await billing.collectPayment(A(), { amountMinor: 500n, idempotencyKey: 'x' })).toEqual({
      status: 'DECLINED',
      reason: 'test decline',
    });
    expect((await billing.getBalance(A())).paidMinor).toBe(0);
  });

  it('a provider reference is booked once: a replayed success cannot credit the same payment twice', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    const replaying: PaymentAdapter = { charge: async () => ({ status: 'SUCCEEDED', providerRef: 'same-ref' }) };
    const svc = new BillingService(prisma, replaying);
    await svc.collectPayment(A(), { amountMinor: 100n, idempotencyKey: 'k1' });
    await expect(svc.collectPayment(A(), { amountMinor: 100n, idempotencyKey: 'k1' })).rejects.toThrow();
    expect((await billing.getBalance(A())).paidMinor).toBe(100);
  });
});
