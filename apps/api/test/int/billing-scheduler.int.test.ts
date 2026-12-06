// Sprint 12 (vault 38): the rating scheduler against Postgres. Two scheduler instances (two API replicas) run at the same
// time. The usage lines and the ledger must come out exactly as if one pass had run once: each CDR is rated once.
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { PrismaService } from '../../src/database/prisma.service.js';
import { parseTenantId } from '../../src/database/tenant-id.js';
import { RatingService } from '../../src/modules/billing/rating.service.js';
import { RatingScheduler } from '../../src/modules/billing/rating-scheduler.js';
import { PgRatingTenantSource } from '../../src/modules/billing/rating-scheduler.service.js';
import { insertCdr, insertPlan, insertRates } from '../helpers/billing-fixtures.js';
import { asOwner, ownerPool, resetDb, seedTenants, type PgPool, type Seed } from '../helpers/db.js';
import { describeDb, TEST_DATABASE_URL } from '../helpers/env.js';

const NOV_15 = new Date('2026-11-15T10:00:00Z');

describeDb('12 rating scheduler: parallel and repeated passes rate each CDR once', () => {
  let owner: PgPool;
  let prisma: PrismaService;
  let seed: Seed;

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
  });

  const schedulerForOneReplica = () =>
    new RatingScheduler({ tenants: new PgRatingTenantSource(prisma), rating: new RatingService(prisma), intervalMs: 1000 });

  const call = (startedAt: Date, leg: 'A' | 'B' = 'A') => ({
    leg,
    sipUser: 'tenanta-1001',
    callerNumber: '1001',
    destinationNumber: '+442071234567',
    startedAt,
    billsec: 30,
  });

  async function ledgerTotals(tenantId: string): Promise<{ debit: bigint; credit: bigint; entries: number }> {
    return prisma.withTenant(parseTenantId(tenantId), async (tx) => {
      const rows = await tx.ledgerEntry.findMany({ select: { side: true, amountMinor: true } });
      let debit = 0n;
      let credit = 0n;
      for (const r of rows) {
        if (r.side === 'DEBIT') debit += r.amountMinor;
        else credit += r.amountMinor;
      }
      return { debit, credit, entries: rows.length };
    });
  }

  it('two replicas passing at the same time book every CDR exactly once, and the journal balances', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }]);
    for (let i = 0; i < 25; i++) await insertCdr(owner, seed.A.id, call(new Date(NOV_15.getTime() + i * 1000)));
    await insertCdr(owner, seed.A.id, call(NOV_15, 'B')); // leg B: one usage line, never charged
    await insertPlan(owner, seed.B.id, { incrementSec: 1 });
    await insertRates(owner, seed.B.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }]);
    for (let i = 0; i < 3; i++) await insertCdr(owner, seed.B.id, call(new Date(NOV_15.getTime() + i * 1000)));

    const [first, second] = await Promise.all([schedulerForOneReplica().runOnce(), schedulerForOneReplica().runOnce()]);

    expect(first.failed + second.failed).toBe(0);
    expect(first.created + second.created).toBe(26 + 3);

    for (const tenant of [seed.A.id, seed.B.id]) {
      const lines = await prisma.withTenant(parseTenantId(tenant), (tx) => tx.usageLine.findMany({ select: { cdrId: true } }));
      expect(new Set(lines.map((l) => l.cdrId)).size).toBe(lines.length);
    }
    const a = await ledgerTotals(seed.A.id);
    // 25 billable calls of 30 s at 3600 millicents/min: ceil(30 * 3600 / 60000) = 2 minor units each.
    expect(a.debit).toBe(50n);
    expect(a.credit).toBe(50n);
  });

  it('a later pass after the first books nothing, and the ledger is unchanged', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }]);
    await insertCdr(owner, seed.A.id, call(NOV_15));
    await schedulerForOneReplica().runOnce();
    const before = await ledgerTotals(seed.A.id);

    const replay = await schedulerForOneReplica().runOnce();

    expect(replay.created).toBe(0);
    expect(await ledgerTotals(seed.A.id)).toEqual(before);
  });

  it('a tenant without a rate plan is passed over without failing the pass, and its CDRs stay unrated', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }]);
    await insertCdr(owner, seed.A.id, call(NOV_15));
    await insertCdr(owner, seed.B.id, call(NOV_15)); // tenant B has no plan

    const result = await schedulerForOneReplica().runOnce();

    expect(result.failed).toBe(0);
    expect(result.created).toBe(1);
    const bLines = await prisma.withTenant(parseTenantId(seed.B.id), (tx) => tx.usageLine.count());
    expect(bLines).toBe(0);
  });

  it('the scheduled tenant list comes from the existing tenant directory and holds only tenant UUIDs', async () => {
    const ids = await new PgRatingTenantSource(prisma).listTenantIds();
    expect(ids).toEqual(expect.arrayContaining([seed.A.id, seed.B.id]));
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  it('without a tenant context the app role sees no usage lines, so the rated rows are visible only inside the tenant', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, [{ direction: 'OUTBOUND', prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' }]);
    await insertCdr(owner, seed.A.id, call(NOV_15));
    await schedulerForOneReplica().runOnce();

    expect(await prisma.usageLine.count()).toBe(0);
    const seen = await asOwner(owner, seed.A.id, (c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM usage_lines'));
    expect(Number(seen.rows[0]!.n)).toBe(1);
  });
});
