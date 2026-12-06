// Sprint 13: self-serve workspace creation, subscriptions, trial sweep and suspension, through the real database and
// the runtime role (azid_app). Proves the function grants, FORCE RLS on subscriptions, and that no direct insert is allowed.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appPool, asOwner, expectSqlState, ownerPool, type PgPool } from '../helpers/db.js';
import { describeDb } from '../helpers/env.js';

describeDb('sprint13 public signup and subscriptions', () => {
  let owner: PgPool;
  let app: PgPool;
  const created: string[] = [];

  beforeAll(() => {
    owner = ownerPool();
    app = appPool();
  });

  afterAll(async () => {
    for (const tenantId of created) {
      await asOwner(owner, tenantId, async (c) => {
        await c.query('DELETE FROM subscriptions WHERE tenant_id = $1', [tenantId]);
        await c.query('DELETE FROM users WHERE tenant_id = $1', [tenantId]);
        await c.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
      });
    }
    await app?.end();
    await owner?.end();
  });

  async function createWorkspace(opts: { email: string; trialEndsAt: Date; plan?: string }): Promise<{ tenantId: string; userId: string }> {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const slug = `t${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT public_create_workspace($1::uuid, $2::text, $3::text, $4::uuid, $5::text, $6::text, $7::text, $8::text, $9::text, $10::integer, $11::integer, $12::timestamptz)`,
        [tenantId, slug, 'Acme Test', userId, opts.email, '$argon2id$v=19$m=19456,t=2,p=1$stub$stub', 'Sara', 'Ali', opts.plan ?? 'starter', 5, 2, opts.trialEndsAt],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    created.push(tenantId);
    return { tenantId, userId };
  }

  it('creates tenant, admin and trial subscription, visible only inside that tenant', async () => {
    const email = `signup-${randomUUID()}@example.invalid`;
    const trialEndsAt = new Date(Date.now() + 14 * 86_400_000);
    const { tenantId, userId } = await createWorkspace({ email, trialEndsAt });

    const own = await asOwner(owner, tenantId, async (c) => {
      const t = await c.query<{ status: string }>('SELECT status FROM tenants WHERE id = $1', [tenantId]);
      const u = await c.query<{ role: string }>('SELECT role::text AS role FROM users WHERE id = $1', [userId]);
      const s = await c.query<{ status: string; plan_id: string; max_seats: number; max_numbers: number }>(
        'SELECT status::text AS status, plan_id, max_seats, max_numbers FROM subscriptions WHERE tenant_id = $1',
        [tenantId],
      );
      return { t: t.rows[0], u: u.rows[0], s: s.rows[0] };
    });
    expect(own.t).toEqual({ status: 'ACTIVE' });
    expect(own.u).toEqual({ role: 'ADMIN' });
    expect(own.s).toEqual({ status: 'TRIALING', plan_id: 'starter', max_seats: 5, max_numbers: 2 });

    // Another tenant context cannot see this subscription.
    const otherTenant = randomUUID();
    const leak = await asOwner(owner, otherTenant, async (c) => {
      const r = await c.query('SELECT 1 FROM subscriptions WHERE tenant_id = $1', [tenantId]);
      return r.rowCount;
    });
    expect(leak).toBe(0);
  });

  it('refuses a second account with the same email (unique on users.email)', async () => {
    const email = `dup-${randomUUID()}@example.invalid`;
    await createWorkspace({ email, trialEndsAt: new Date(Date.now() + 86_400_000) });
    const err = await createWorkspace({ email, trialEndsAt: new Date(Date.now() + 86_400_000) }).catch((e: unknown) => e);
    expect(String((err as Error).message)).toMatch(/users_email_key/);
  });

  it('runtime role cannot insert a subscription directly (creation only through the function)', async () => {
    const { tenantId } = await createWorkspace({ email: `direct-${randomUUID()}@example.invalid`, trialEndsAt: new Date(Date.now() + 86_400_000) });
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
      await expectSqlState(
        client.query(`INSERT INTO subscriptions (tenant_id, plan_id, status) VALUES ($1, 'enterprise', 'ACTIVE')`, [tenantId]),
        '42501',
      );
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('sweep returns a tenant whose trial ended, and suspension stops it', async () => {
    const past = new Date(Date.now() - 60_000);
    const { tenantId } = await createWorkspace({ email: `trial-${randomUUID()}@example.invalid`, trialEndsAt: past });

    const ids = await app.query<{ tenant_id: string }>('SELECT subscriptions_past_trial_ids(now()) AS tenant_id');
    expect(ids.rows.map((r) => r.tenant_id)).toContain(tenantId);

    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT suspend_unpaid_tenant($1::uuid)', [tenantId]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const after = await asOwner(owner, tenantId, async (c) => {
      const t = await c.query<{ status: string }>('SELECT status::text AS status FROM tenants WHERE id = $1', [tenantId]);
      const s = await c.query<{ status: string }>('SELECT status::text AS status FROM subscriptions WHERE tenant_id = $1', [tenantId]);
      return { tenant: t.rows[0]?.status, sub: s.rows[0]?.status };
    });
    expect(after).toEqual({ tenant: 'SUSPENDED', sub: 'PAST_DUE' });

    const stillDue = await app.query<{ tenant_id: string }>('SELECT subscriptions_past_trial_ids(now()) AS tenant_id');
    expect(stillDue.rows.map((r) => r.tenant_id)).not.toContain(tenantId);
  });
});
