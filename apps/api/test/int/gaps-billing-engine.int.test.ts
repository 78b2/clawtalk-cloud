// QA gap tests for the billing engine under concurrency (Sprint 9, vault 31 sections 3, 4 and 5). The existing engine tests
// run one call at a time. These run racing workers against real PostgreSQL: concurrent rating runs book each CDR once,
// concurrent invoice runs invoice each usage line once, and a payment reference reported twice at once books once.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { PrismaService } from '../../src/database/prisma.service.js';
import { usageJournal } from '../../src/modules/billing/billing-ledger.js';
import { rateCdr } from '../../src/modules/billing/billing-rating.js';
import { BillingService } from '../../src/modules/billing/billing.service.js';
import { InvoiceService } from '../../src/modules/billing/invoice.service.js';
import type { PaymentAdapter } from '../../src/modules/billing/payment-adapter.js';
import { RatingService } from '../../src/modules/billing/rating.service.js';
import { insertCdr, insertPlan, insertRates } from '../helpers/billing-fixtures.js';
import { asOwner, ownerPool, resetDb, seedTenants, type PgPool, type Seed } from '../helpers/db.js';
import { describeDb, TEST_DATABASE_URL } from '../helpers/env.js';
import { InMemoryPaymentAdapter } from '../helpers/in-memory-payment-adapter.js';

const NOV_15 = new Date('2026-11-15T10:00:00Z');
const RATES = [
  { direction: 'OUTBOUND' as const, prefix: '44', rateMillicentsPerMin: 3600, effectiveFrom: '2026-01-01' },
  { direction: 'OUTBOUND' as const, prefix: '1', rateMillicentsPerMin: 1210, effectiveFrom: '2026-01-01' },
];

describeDb('gap: the billing engine under concurrent workers (vault 31)', () => {
  let owner: PgPool;
  let prisma: PrismaService;
  let seed: Seed;
  let rating: RatingService;
  let invoices: InvoiceService;
  let billing: BillingService;

  beforeAll(async () => {
    owner = ownerPool(4);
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
    billing = new BillingService(prisma, new InMemoryPaymentAdapter());
  });

  const A = () => seed.A.id;

  /** Receivable and revenue in minor units, from the entries (never a stored balance). */
  async function balances(tenantId: string): Promise<{ receivable: bigint; revenue: bigint }> {
    const { rows } = await asOwner(owner, tenantId, (c) =>
      c.query<{ account: string; side: string; total: string }>(
        `SELECT account, side, COALESCE(SUM(amount_minor), 0)::text AS total FROM ledger_entries GROUP BY account, side`,
      ),
    );
    const total = (account: string, side: string) => BigInt(rows.find((r) => r.account === account && r.side === side)?.total ?? '0');
    return {
      receivable: total('RECEIVABLE', 'DEBIT') - total('RECEIVABLE', 'CREDIT'),
      revenue: total('REVENUE', 'CREDIT') - total('REVENUE', 'DEBIT'),
    };
  }

  async function seedUsage(): Promise<void> {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, RATES);
    for (let i = 0; i < 24; i++) {
      await insertCdr(owner, seed.A.id, {
        leg: 'A',
        sipUser: 'tenanta-1001',
        callerNumber: '1001',
        destinationNumber: `+4420712345${String(10 + i)}`,
        startedAt: NOV_15,
        billsec: 1 + i * 2,
      });
    }
    for (let i = 0; i < 6; i++) {
      await insertCdr(owner, seed.A.id, {
        leg: 'B',
        sipUser: 'tenanta-1001',
        callerNumber: '1001',
        destinationNumber: '+442071234567',
        startedAt: NOV_15,
        billsec: 30,
      });
    }
  }

  /** One statement: `n` answered outbound A-legs for tenant A (long enough that racing rating transactions overlap). */
  async function bulkCdrs(n: number): Promise<void> {
    await asOwner(owner, seed.A.id, (c) =>
      c.query(
        `INSERT INTO cdrs (id, tenant_id, call_id, leg_uuid, leg, fs_node, sip_user, caller_number, destination_number,
                           started_at, answered_at, ended_at, billsec, hangup_cause, disposition)
         SELECT gen_random_uuid(), $1::uuid, gen_random_uuid(), gen_random_uuid(), 'A'::"CdrLeg", 'fs1', 'tenanta-1001', '1001',
                '+4420712' || lpad(g::text, 5, '0'), $2::timestamptz, $2::timestamptz,
                $2::timestamptz + make_interval(secs => (g % 60) + 1), (g % 60) + 1, 'NORMAL_CLEARING', 'ANSWERED'::"CdrDisposition"
           FROM generate_series(1, $3::int) AS g`,
        [seed.A.id, NOV_15.toISOString(), n],
      ),
    );
  }

  it('concurrent rating runs book each CDR once: the usage lines, the created count and the ledger all agree', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, RATES);
    await bulkCdrs(300);
    // One client per worker, as separate API instances would have: a single Prisma client runs its transactions one after
    // another, which would hide the race this test is for.
    const workers = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const client = new PrismaService({ connectionString: TEST_DATABASE_URL });
        await client.$connect();
        return { client, rating: new RatingService(client) };
      }),
    );
    let runs: Array<{ created: number }>;
    try {
      runs = await Promise.all(workers.map((w) => w.rating.rateNewCdrs(A())));
    } finally {
      await Promise.all(workers.map((w) => w.client.$disconnect()));
    }

    expect(runs.reduce((sum, r) => sum + r.created, 0)).toBe(300);
    const lines = await prisma.withTenant(A(), (tx) => tx.usageLine.findMany({ select: { amountMinor: true } }));
    expect(lines).toHaveLength(300);
    const amount = lines.reduce((sum, l) => sum + l.amountMinor, 0n);
    const books = await balances(seed.A.id);
    expect(books.receivable).toBe(amount);
    expect(books.revenue).toBe(amount);
  });

  it('a CDR that another worker books while this run is in flight is booked once (the lost insert is skipped, no second journal)', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    await insertRates(owner, seed.A.id, RATES);
    await bulkCdrs(20);
    const [cdr] = (
      await asOwner(owner, seed.A.id, (c) =>
        c.query<{ id: string; leg: 'A' | 'B'; sip_user: string | null; caller_number: string | null; destination_number: string | null; billsec: number; started_at: Date }>(
          `SELECT id, leg::text AS leg, sip_user, caller_number, destination_number, billsec, started_at FROM cdrs ORDER BY started_at, id LIMIT 1`,
        ),
      )
    ).rows;
    const decision = rateCdr(
      {
        leg: cdr!.leg,
        sipUser: cdr!.sip_user,
        callerNumber: cdr!.caller_number,
        destinationNumber: cdr!.destination_number,
        billsec: cdr!.billsec,
        startedAt: cdr!.started_at,
      },
      { incrementSec: 1 },
      RATES,
    );
    expect(decision.amountMinor).toBeGreaterThan(0n);

    // Worker B books the first CDR the way RatingService does, inside a transaction it holds open (not committed yet).
    const bClient = new PrismaService({ connectionString: TEST_DATABASE_URL });
    await bClient.$connect();
    const lineId = randomUUID();
    let lineWritten!: () => void;
    const written = new Promise<void>((resolve) => (lineWritten = resolve));
    let commit!: () => void;
    const hold = new Promise<void>((resolve) => (commit = resolve));
    const bDone = bClient
      .withTenant(A(), async (tx) => {
        await tx.usageLine.create({
          data: {
            id: lineId,
            tenantId: A(),
            cdrId: cdr!.id,
            direction: decision.direction,
            ratingStatus: decision.ratingStatus,
            currency: 'USD',
            incrementSec: 1,
            billsec: cdr!.billsec,
            billedSec: decision.billedSec,
            rateMillicentsPerMin: decision.rateMillicentsPerMin,
            ratedNumber: decision.ratedNumber,
            amountMinor: decision.amountMinor,
            startedAt: cdr!.started_at,
          },
        });
        await tx.ledgerEntry.createMany({
          data: usageJournal(decision.amountMinor).map((e) => ({
            tenantId: A(),
            journalId: lineId,
            account: e.account,
            side: e.side,
            amountMinor: e.amountMinor,
            currency: 'USD',
            source: 'USAGE',
            usageLineId: lineId,
          })),
        });
        lineWritten();
        await hold;
      })
      .finally(() => bClient.$disconnect());
    await written;

    // Worker C rates every CDR while B's line is uncommitted: it cannot see that line, so it reaches the CDR and waits on B.
    const cClient = new PrismaService({ connectionString: TEST_DATABASE_URL });
    await cClient.$connect();
    const run = new RatingService(cClient).rateNewCdrs(A()).finally(() => cClient.$disconnect());
    await new Promise((resolve) => setTimeout(resolve, 300));
    commit();
    await bDone;
    const result = await run;

    expect(result.created).toBe(19);
    const lines = await prisma.withTenant(A(), (tx) => tx.usageLine.findMany({ select: { cdrId: true, amountMinor: true } }));
    expect(lines).toHaveLength(20);
    expect(new Set(lines.map((l) => l.cdrId)).size).toBe(20);
    const amount = lines.reduce((sum, l) => sum + l.amountMinor, 0n);
    const books = await balances(seed.A.id);
    expect(books.receivable).toBe(amount);
    expect(books.revenue).toBe(amount);
  });

  it('concurrent invoice runs issue one invoice, and every usage line is invoiced exactly once', async () => {
    await seedUsage();
    await rating.rateNewCdrs(A());
    const period = { from: '2026-11-15', to: '2026-11-15' };

    const results = await Promise.allSettled([1, 2, 3].map(() => invoices.issueInvoice(A(), period)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    const issued = results.flatMap((r) => (r.status === 'fulfilled' && r.value !== null ? [r.value] : []));
    expect(issued).toHaveLength(1);

    const { rows } = await asOwner(owner, seed.A.id, (c) =>
      c.query<{ invoices: number; lines: number; billable: number; linesTotal: string }>(
        `SELECT (SELECT count(*)::int FROM invoices) AS invoices,
                (SELECT count(*)::int FROM invoice_lines) AS lines,
                (SELECT count(*)::int FROM usage_lines WHERE amount_minor > 0) AS billable,
                (SELECT COALESCE(SUM(amount_minor), 0)::text FROM invoice_lines) AS "linesTotal"`,
      ),
    );
    expect(rows[0]).toMatchObject({ invoices: 1, lines: rows[0]!.billable });
    expect(Number(rows[0]!.linesTotal)).toBe(issued[0]!.totalMinor);
  });

  it('two concurrent payments that report the same provider reference book once', async () => {
    await insertPlan(owner, seed.A.id, { incrementSec: 1 });
    const replaying: PaymentAdapter = { charge: async () => ({ status: 'SUCCEEDED', providerRef: 'same-ref' }) };
    const svc = new BillingService(prisma, replaying);

    const results = await Promise.allSettled([
      svc.collectPayment(A(), { amountMinor: 100n, idempotencyKey: 'k1' }),
      svc.collectPayment(A(), { amountMinor: 100n, idempotencyKey: 'k2' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await billing.getBalance(A())).paidMinor).toBe(100);
  });
});
