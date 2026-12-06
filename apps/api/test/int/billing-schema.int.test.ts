// Sprint 9 (vault 31): billing tables. FORCE RLS per tenant, CHECK constraints, balanced journals enforced at COMMIT,
// immutable usage/ledger/invoice rows (trigger, also for the owner), per-tenant invoice numbers, and grants to azid_app.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { asOwner, appPool, expectSqlState, ownerPool, resetDb, seedTenants, type PgPool, type Seed } from '../helpers/db.js';
import { describeDb } from '../helpers/env.js';

const BILLING_TABLES = ['rate_plans', 'rate_rows', 'usage_lines', 'ledger_entries', 'invoices', 'invoice_lines'];

async function insertPlan(c: import('pg').PoolClient, tenantId: string, extra: { currency?: string; increment?: number } = {}) {
  const id = randomUUID();
  await c.query(
    `INSERT INTO rate_plans (id, tenant_id, name, currency, increment_sec) VALUES ($1, $2, 'Std', $3, $4)`,
    [id, tenantId, extra.currency ?? 'USD', extra.increment ?? 6],
  );
  return id;
}

async function insertUsageLine(c: import('pg').PoolClient, tenantId: string): Promise<string> {
  const id = randomUUID();
  await c.query(
    `INSERT INTO usage_lines (id, tenant_id, cdr_id, direction, rating_status, currency, increment_sec, billsec, billed_sec,
                              rate_millicents_per_min, rated_number, amount_minor, started_at)
     VALUES ($1, $2, $3, 'OUTBOUND', 'RATED', 'USD', 6, 47, 48, 3600, '442071234567', 3, now())`,
    [id, tenantId, randomUUID()],
  );
  return id;
}

describeDb('9 billing schema: RLS, CHECKs, immutability, grants', () => {
  let owner: PgPool;
  let app: PgPool;
  let seed: Seed;

  beforeAll(() => {
    owner = ownerPool();
    app = appPool();
  });
  afterAll(async () => {
    await owner?.end();
    await app?.end();
  });
  beforeEach(async () => {
    await resetDb(owner);
    seed = await seedTenants(owner);
  });

  it('every billing table has RLS enabled and FORCEd, with one tenant policy for ALL', async () => {
    const { rows } = await owner.query<{ relname: string; rls: boolean; force: boolean; policies: number }>(
      `SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
              (SELECT count(*)::int FROM pg_policies p
                WHERE p.schemaname = 'public' AND p.tablename = c.relname AND p.cmd = 'ALL'
                  AND p.qual LIKE '%app_current_tenant_id()%' AND p.with_check LIKE '%app_current_tenant_id()%') AS policies
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
      [BILLING_TABLES],
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([...BILLING_TABLES].sort());
    for (const r of rows) {
      expect(r.rls, `${r.relname} RLS enabled`).toBe(true);
      expect(r.force, `${r.relname} RLS forced`).toBe(true);
      expect(r.policies, `${r.relname} tenant policy`).toBe(1);
    }
  });

  it('tenant isolation for azid_app: a tenant sees only its own rows, and cannot write into another tenant', async () => {
    await asOwner(app, seed.A.id, (c) => insertPlan(c, seed.A.id));
    const seenByB = await asOwner(app, seed.B.id, (c) => c.query<{ n: number }>(`SELECT count(*)::int AS n FROM rate_plans`));
    expect(seenByB.rows[0]!.n).toBe(0);
    const seenByA = await asOwner(app, seed.A.id, (c) => c.query<{ n: number }>(`SELECT count(*)::int AS n FROM rate_plans`));
    expect(seenByA.rows[0]!.n).toBe(1);
    // Without a tenant context RLS shows nothing (fails closed).
    const noCtx = await asOwner(app, null, (c) => c.query<{ n: number }>(`SELECT count(*)::int AS n FROM usage_lines`));
    expect(noCtx.rows[0]!.n).toBe(0);
    // WITH CHECK: a row for tenant A inserted in tenant B's context is refused.
    await expectSqlState(
      asOwner(app, seed.B.id, (c) => insertPlan(c, seed.A.id)),
      '42501',
    );
  });

  it('CHECK constraints: increment in (1, 6, 60), ISO currency, direction, side, positive journal amounts, non-negative usage', async () => {
    const tid = seed.A.id;
    await expectSqlState(asOwner(owner, tid, (c) => insertPlan(c, tid, { increment: 5 })), '23514');
    await expectSqlState(asOwner(owner, tid, (c) => insertPlan(c, tid, { currency: 'usd' })), '23514');
    const planId = await asOwner(owner, tid, (c) => insertPlan(c, tid));
    await expectSqlState(
      asOwner(owner, tid, (c) =>
        c.query(
          `INSERT INTO rate_rows (id, tenant_id, plan_id, direction, prefix, rate_millicents_per_min, effective_from)
           VALUES ($1, $2, $3, 'SIDEWAYS', '44', 100, '2026-01-01')`,
          [randomUUID(), tid, planId],
        ),
      ),
      '23514',
    );
    await expectSqlState(
      asOwner(owner, tid, (c) =>
        c.query(
          `INSERT INTO ledger_entries (id, tenant_id, journal_id, account, side, amount_minor, currency, source)
           VALUES ($1, $2, $3, 'RECEIVABLE', 'BOTH', 10, 'USD', 'USAGE')`,
          [randomUUID(), tid, randomUUID()],
        ),
      ),
      '23514',
    );
    await expectSqlState(
      asOwner(owner, tid, (c) =>
        c.query(
          `INSERT INTO ledger_entries (id, tenant_id, journal_id, account, side, amount_minor, currency, source)
           VALUES ($1, $2, $3, 'RECEIVABLE', 'DEBIT', 0, 'USD', 'USAGE')`,
          [randomUUID(), tid, randomUUID()],
        ),
      ),
      '23514',
    );
    await expectSqlState(
      asOwner(owner, tid, (c) =>
        c.query(
          `INSERT INTO usage_lines (id, tenant_id, cdr_id, rating_status, currency, increment_sec, billsec, billed_sec, amount_minor, started_at)
           VALUES ($1, $2, $3, 'NOT_BILLABLE', 'USD', 1, 0, 0, -5, now())`,
          [randomUUID(), tid, randomUUID()],
        ),
      ),
      '23514',
    );
    // Amount must equal ceil(billed_sec * rate / 60000): a wrong rounding is refused by the database.
    await expectSqlState(
      asOwner(owner, tid, (c) =>
        c.query(
          `INSERT INTO usage_lines (id, tenant_id, cdr_id, direction, rating_status, currency, increment_sec, billsec, billed_sec,
                                    rate_millicents_per_min, amount_minor, started_at)
           VALUES ($1, $2, $3, 'OUTBOUND', 'RATED', 'USD', 6, 47, 48, 3600, 2, now())`,
          [randomUUID(), tid, randomUUID()],
        ),
      ),
      '23514',
    );
  });

  it('usage_lines.cdr_id is unique: a CDR is rated at most once', async () => {
    const tid = seed.A.id;
    const cdr = randomUUID();
    const insertFor = (id: string) =>
      asOwner(owner, tid, (c) =>
        c.query(
          `INSERT INTO usage_lines (id, tenant_id, cdr_id, rating_status, currency, increment_sec, billsec, billed_sec, amount_minor, started_at)
           VALUES ($1, $2, $3, 'NOT_BILLABLE', 'USD', 1, 0, 0, 0, now())`,
          [id, tid, cdr],
        ),
      );
    await insertFor(randomUUID());
    await expectSqlState(insertFor(randomUUID()), '23505');
  });

  it('a journal that does not balance is refused at COMMIT', async () => {
    const tid = seed.A.id;
    const journal = randomUUID();
    await expectSqlState(
      asOwner(owner, tid, (c) =>
        c.query(
          `INSERT INTO ledger_entries (id, tenant_id, journal_id, account, side, amount_minor, currency, source)
           VALUES ($1, $2, $3, 'RECEIVABLE', 'DEBIT', 100, 'USD', 'USAGE')`,
          [randomUUID(), tid, journal],
        ),
      ),
      '23514',
    );
  });

  it('a balanced journal commits (positive control for the COMMIT-time check)', async () => {
    const tid = seed.A.id;
    const journal = randomUUID();
    await asOwner(owner, tid, async (c) => {
      await c.query(
        `INSERT INTO ledger_entries (id, tenant_id, journal_id, account, side, amount_minor, currency, source)
         VALUES ($1, $2, $3, 'RECEIVABLE', 'DEBIT', 100, 'USD', 'USAGE'), ($4, $2, $3, 'REVENUE', 'CREDIT', 100, 'USD', 'USAGE')`,
        [randomUUID(), tid, journal, randomUUID()],
      );
    });
    // Read inside the tenant context: FORCE RLS hides the rows from a read without one.
    const { rows } = await asOwner(owner, tid, (c) =>
      c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ledger_entries WHERE journal_id = $1`, [journal]),
    );
    expect(rows[0]!.n).toBe(2);
  });

  it('usage lines, ledger entries, invoices and invoice lines cannot be UPDATED or DELETED, even by the owner', async () => {
    const tid = seed.A.id;
    const usageId = await asOwner(owner, tid, (c) => insertUsageLine(c, tid));
    const ledgerJournal = randomUUID();
    const ledgerId = randomUUID();
    await asOwner(owner, tid, (c) =>
      c.query(
        `INSERT INTO ledger_entries (id, tenant_id, journal_id, account, side, amount_minor, currency, source)
         VALUES ($1, $2, $3, 'RECEIVABLE', 'DEBIT', 3, 'USD', 'USAGE'), ($4, $2, $3, 'REVENUE', 'CREDIT', 3, 'USD', 'USAGE')`,
        [ledgerId, tid, ledgerJournal, randomUUID()],
      ),
    );
    const invoiceId = randomUUID();
    const invoiceLineId = randomUUID();
    await asOwner(owner, tid, async (c) => {
      await c.query(
        `INSERT INTO invoices (id, tenant_id, seq, number, currency, period_start, period_end, total_minor, line_count)
         VALUES ($1, $2, 1, 'INV-000001', 'USD', '2026-11-01', '2026-11-30', 3, 1)`,
        [invoiceId, tid],
      );
      await c.query(
        `INSERT INTO invoice_lines (id, tenant_id, invoice_id, usage_line_id, billed_sec, started_at, amount_minor)
         VALUES ($1, $2, $3, $4, 48, now(), 3)`,
        [invoiceLineId, tid, invoiceId, usageId],
      );
    });

    const cases: Array<[string, string]> = [
      [`UPDATE usage_lines SET amount_minor = 0 WHERE id = '${usageId}'`, 'usage_lines'],
      [`DELETE FROM usage_lines WHERE id = '${usageId}'`, 'usage_lines'],
      [`UPDATE ledger_entries SET amount_minor = 1 WHERE id = '${ledgerId}'`, 'ledger_entries'],
      [`DELETE FROM ledger_entries WHERE id = '${ledgerId}'`, 'ledger_entries'],
      [`UPDATE invoices SET total_minor = 0 WHERE id = '${invoiceId}'`, 'invoices'],
      [`DELETE FROM invoices WHERE id = '${invoiceId}'`, 'invoices'],
      [`UPDATE invoice_lines SET amount_minor = 0 WHERE id = '${invoiceLineId}'`, 'invoice_lines'],
      [`DELETE FROM invoice_lines WHERE id = '${invoiceLineId}'`, 'invoice_lines'],
    ];
    for (const [sql] of cases) {
      await expect(asOwner(owner, tid, (c) => c.query(sql)), sql).rejects.toThrow(/immutable/);
    }
  });

  it('invoice numbers are a sequence per tenant: (tenant, seq) is unique, another tenant may use seq 1 again', async () => {
    const insertInvoice = (tid: string, seq: number) =>
      asOwner(owner, tid, (c) =>
        c.query(
          `INSERT INTO invoices (id, tenant_id, seq, number, currency, period_start, period_end, total_minor, line_count)
           VALUES ($1, $2, $3, $4, 'USD', '2026-11-01', '2026-11-30', 0, 0)`,
          [randomUUID(), tid, seq, `INV-${String(seq).padStart(6, '0')}`],
        ),
      );
    await insertInvoice(seed.A.id, 1);
    await expectSqlState(insertInvoice(seed.A.id, 1), '23505');
    await insertInvoice(seed.B.id, 1);
  });

  it('azid_app can rate and write (INSERT) but cannot UPDATE usage or DELETE ledger rows', async () => {
    const tid = seed.A.id;
    await asOwner(app, tid, (c) => insertUsageLine(c, tid));
    await expectSqlState(asOwner(app, tid, (c) => c.query(`UPDATE usage_lines SET amount_minor = 0`)), '42501');
    await expectSqlState(asOwner(app, tid, (c) => c.query(`DELETE FROM ledger_entries`)), '42501');
    await expectSqlState(asOwner(app, tid, (c) => c.query(`DELETE FROM invoices`)), '42501');
  });

  it('azid_app may change only the spend cap on rate_plans (column grant)', async () => {
    const tid = seed.A.id;
    await asOwner(owner, tid, (c) => insertPlan(c, tid));
    await asOwner(app, tid, (c) => c.query(`UPDATE rate_plans SET spend_cap_minor = 5000`));
    const { rows } = await asOwner(owner, tid, (c) => c.query<{ cap: string }>(`SELECT spend_cap_minor::text AS cap FROM rate_plans`));
    expect(rows[0]!.cap).toBe('5000');
    await expectSqlState(asOwner(app, tid, (c) => c.query(`UPDATE rate_plans SET currency = 'EUR'`)), '42501');
  });
});
