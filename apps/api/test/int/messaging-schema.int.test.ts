// Sprint 10: messaging tables (conversations, messages, provider_events). RLS FORCE, CHECK constraints, composite
// foreign keys, uniqueness per channel, and grants for azid_app. Runs against azidtalk_test.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { appPool, asOwner, expectSqlState, ownerPool, resetDb, seedTenants, type PgPool, type Seed } from '../helpers/db.js';
import { describeDb } from '../helpers/env.js';

interface ConvOpts {
  id?: string;
  channel?: 'SMS' | 'WHATSAPP';
  contact?: string;
  business?: string;
  assigned?: string | null;
}

describeDb('Sprint 10 messaging schema (RLS, CHECKs, uniqueness, grants)', () => {
  let owner: PgPool;
  let app: PgPool;
  let seed: Seed;

  beforeAll(() => {
    owner = ownerPool();
    app = appPool();
  });
  afterAll(async () => {
    await app?.end();
    await owner?.end();
  });
  beforeEach(async () => {
    await resetDb(owner);
    seed = await seedTenants(owner);
  });

  async function conversation(tenantId: string, o: ConvOpts = {}): Promise<string> {
    const id = o.id ?? randomUUID();
    await asOwner(owner, tenantId, (c) =>
      c.query(
        `INSERT INTO conversations (id, tenant_id, channel, contact_number, business_number, assigned_user_id, last_inbound_at, updated_at)
         VALUES ($1, $2, $3::"MessagingChannel", $4, $5, $6, now(), now())`,
        [id, tenantId, o.channel ?? 'WHATSAPP', o.contact ?? '+15550199', o.business ?? '+15550100', o.assigned ?? null],
      ),
    );
    return id;
  }

  async function message(
    tenantId: string,
    conversationId: string,
    o: {
      direction?: 'INBOUND' | 'OUTBOUND';
      status?: string;
      body?: string;
      channel?: 'SMS' | 'WHATSAPP';
      templateId?: string | null;
      providerMessageId?: string | null;
    } = {},
  ): Promise<void> {
    await asOwner(owner, tenantId, (c) =>
      c.query(
        `INSERT INTO messages (id, tenant_id, conversation_id, channel, direction, status, body, template_id, provider_message_id, updated_at)
         VALUES ($1, $2, $3, $4::"MessagingChannel", $5::"MessageDirection", $6::"MessageStatus", $7, $8, $9, now())`,
        [
          randomUUID(),
          tenantId,
          conversationId,
          o.channel ?? 'SMS',
          o.direction ?? 'INBOUND',
          o.status ?? 'RECEIVED',
          o.body ?? 'hello',
          o.templateId ?? null,
          o.providerMessageId ?? null,
        ],
      ),
    );
  }

  it('the three messaging tables have ENABLE + FORCE row-level security and a tenant policy with USING and WITH CHECK', async () => {
    const { rows } = await owner.query<{ relname: string; rls: boolean; force: boolean }>(
      `SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS force
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname IN ('conversations', 'messages', 'provider_events')
        ORDER BY c.relname`,
    );
    expect(rows.map((r) => [r.relname, r.rls, r.force])).toEqual([
      ['conversations', true, true],
      ['messages', true, true],
      ['provider_events', true, true],
    ]);
    const { rows: policies } = await owner.query<{ tablename: string; cmd: string; qual: string | null; with_check: string | null }>(
      `SELECT tablename, cmd, qual, with_check FROM pg_policies
        WHERE schemaname = 'public' AND tablename IN ('conversations', 'messages', 'provider_events')`,
    );
    expect(policies.length).toBe(3);
    for (const p of policies) {
      expect(p.cmd).toBe('ALL');
      expect(p.qual).toMatch(/app_current_tenant_id\(\)/);
      expect(p.with_check).toMatch(/app_current_tenant_id\(\)/);
    }
  });

  // The body column is VARCHAR(1600), so the database itself refuses an oversize body (22001, string_data_right_truncation).
  it('refuses a body longer than 1600 characters (22001) and accepts exactly 1600', async () => {
    const convId = await conversation(seed.A.id);
    await message(seed.A.id, convId, { body: 'a'.repeat(1600) });
    await expectSqlState(message(seed.A.id, convId, { body: 'a'.repeat(1601) }), '22001');
  });

  it('counts the body limit in characters, so an emoji is one character', async () => {
    const convId = await conversation(seed.A.id);
    await message(seed.A.id, convId, { body: '😀'.repeat(1600) });
    await expectSqlState(message(seed.A.id, convId, { body: '😀'.repeat(1601) }), '22001');
  });

  it('refuses an inbound message that is not RECEIVED, and an outbound message that is RECEIVED (23514)', async () => {
    const convId = await conversation(seed.A.id);
    await expectSqlState(message(seed.A.id, convId, { direction: 'INBOUND', status: 'QUEUED' }), '23514');
    await expectSqlState(message(seed.A.id, convId, { direction: 'OUTBOUND', status: 'RECEIVED' }), '23514');
    await message(seed.A.id, convId, { direction: 'OUTBOUND', status: 'DELIVERED' });
  });

  it('refuses a template id on an SMS message, and on an inbound WhatsApp message (23514)', async () => {
    const sms = await conversation(seed.A.id, { channel: 'SMS', contact: '+15550177' });
    const wa = await conversation(seed.A.id, { channel: 'WHATSAPP', contact: '+15550188' });
    await expectSqlState(
      message(seed.A.id, sms, { channel: 'SMS', direction: 'OUTBOUND', status: 'QUEUED', templateId: 'callback_request' }),
      '23514',
    );
    await expectSqlState(message(seed.A.id, wa, { channel: 'WHATSAPP', direction: 'INBOUND', templateId: 'callback_request' }), '23514');
    await message(seed.A.id, wa, { channel: 'WHATSAPP', direction: 'OUTBOUND', status: 'QUEUED', templateId: 'callback_request' });
  });

  it('refuses a contact or business number that is not a phone number (23514)', async () => {
    await expectSqlState(conversation(seed.A.id, { contact: 'alice' }), '23514');
    await expectSqlState(conversation(seed.A.id, { business: '+1 555 0100' }), '23514');
  });

  it('keeps one conversation per tenant, channel and contact (23505); the same number on another channel is a new one', async () => {
    await conversation(seed.A.id, { channel: 'SMS', contact: '+15550199' });
    await expectSqlState(conversation(seed.A.id, { channel: 'SMS', contact: '+15550199' }), '23505');
    await conversation(seed.A.id, { channel: 'WHATSAPP', contact: '+15550199' });
  });

  it('keeps a provider event id unique per channel (23505), across tenants', async () => {
    await asOwner(owner, seed.A.id, (c) =>
      c.query(`INSERT INTO provider_events (tenant_id, channel, event_id, kind) VALUES ($1, 'SMS', 'evt-1', 'INBOUND')`, [seed.A.id]),
    );
    await expectSqlState(
      asOwner(owner, seed.B.id, (c) =>
        c.query(`INSERT INTO provider_events (tenant_id, channel, event_id, kind) VALUES ($1, 'SMS', 'evt-1', 'INBOUND')`, [seed.B.id]),
      ),
      '23505',
    );
    await asOwner(owner, seed.B.id, (c) =>
      c.query(`INSERT INTO provider_events (tenant_id, channel, event_id, kind) VALUES ($1, 'WHATSAPP', 'evt-1', 'INBOUND')`, [seed.B.id]),
    );
  });

  it('keeps a provider message id unique per channel (23505)', async () => {
    const convId = await conversation(seed.A.id);
    await message(seed.A.id, convId, { providerMessageId: 'pm-1' });
    await expectSqlState(message(seed.A.id, convId, { providerMessageId: 'pm-1' }), '23505');
    await message(seed.A.id, convId, { providerMessageId: 'pm-1', channel: 'WHATSAPP' });
  });

  it('tenant B cannot see or create tenant A conversations as the app role (RLS, 42501 on insert)', async () => {
    const convId = await conversation(seed.A.id);
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [seed.B.id]);
      const { rows } = await client.query('SELECT id FROM conversations WHERE id = $1', [convId]);
      expect(rows).toEqual([]);
      await expectSqlState(
        client.query(
          `INSERT INTO conversations (tenant_id, channel, contact_number, business_number, updated_at) VALUES ($1, 'SMS', '+15550123', '+15550100', now())`,
          [seed.A.id],
        ),
        '42501',
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('refuses an assignee from another tenant (composite foreign key, 23503)', async () => {
    await expectSqlState(conversation(seed.A.id, { assigned: seed.B.users[0]!.id }), '23503');
    await conversation(seed.A.id, { assigned: seed.A.users[0]!.id });
  });

  it('refuses a message whose tenant does not own its conversation (composite foreign key, 23503)', async () => {
    const convA = await conversation(seed.A.id);
    await expectSqlState(message(seed.B.id, convA), '23503');
  });

  it('grants azid_app SELECT, INSERT and UPDATE on the messaging tables, and no DELETE on messages or provider events', async () => {
    const { rows } = await owner.query<{ tbl: string; priv: string; ok: boolean }>(
      `SELECT t.tbl, p.priv, has_table_privilege('azid_app', t.tbl, p.priv) AS ok
         FROM (VALUES ('conversations'), ('messages'), ('provider_events')) AS t(tbl)
        CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) AS p(priv)
        ORDER BY 1, 2`,
    );
    const granted = (tbl: string, priv: string) => rows.find((r) => r.tbl === tbl && r.priv === priv)?.ok;
    expect(granted('conversations', 'SELECT')).toBe(true);
    expect(granted('conversations', 'INSERT')).toBe(true);
    expect(granted('conversations', 'UPDATE')).toBe(true);
    expect(granted('messages', 'SELECT')).toBe(true);
    expect(granted('messages', 'INSERT')).toBe(true);
    expect(granted('messages', 'UPDATE')).toBe(true);
    expect(granted('messages', 'DELETE')).toBe(false);
    expect(granted('provider_events', 'SELECT')).toBe(true);
    expect(granted('provider_events', 'INSERT')).toBe(true);
    expect(granted('provider_events', 'UPDATE')).toBe(false);
    expect(granted('provider_events', 'DELETE')).toBe(false);
  });
});
