// Dev fixture seed (spec 20 §8, spec 21 §4): `pnpm --filter @azidtalk/api db:seed:dev`.
// Connects with DATABASE_MIGRATE_URL (owner role). Every row is written inside a transaction with
// `app.current_tenant_id` set transaction-locally, so FORCE RLS applies. Refuses to run in production.
// Executed directly by Node's built-in type stripping: erasable TypeScript only.
import pg from 'pg';
import { PasswordHasher } from '../src/modules/auth/password-hasher.ts';

interface FixtureTenant {
  slug: string;
  name: string;
  id: string;
  extensions: readonly string[];
  tag: string;
}

const TENANTS: readonly FixtureTenant[] = [
  { slug: 'devtest', name: 'Dev Test', id: '00000000-0000-4000-8000-00000000d001', extensions: ['1001', '1002'], tag: '1' },
  { slug: 'devother', name: 'Dev Other', id: '00000000-0000-4000-8000-00000000d002', extensions: ['1001', '1002'], tag: '2' },
];

/** Deterministic valid hex UUIDs per tenant and local user suffix. */
const fixedId = (kind: 'a' | 'b' | 'c', tag: string, num: string): string => `00000000-0000-4000-8000-${kind}${tag}${num.padStart(10, '0')}`;

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('db:seed:dev refuses to run with NODE_ENV=production');
  }
  const url = process.env.DATABASE_MIGRATE_URL;
  if (!url) throw new Error('DATABASE_MIGRATE_URL (the owner role) is not set');
  const fixturePassword = process.env.DEV_FIXTURE_PASSWORD;
  if (!fixturePassword) throw new Error('DEV_FIXTURE_PASSWORD must be set (run `pnpm env:init --add-missing`)');

  const hasher = new PasswordHasher();
  const passwordHash = await hasher.hash(fixturePassword);

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const t of TENANTS) {
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [t.id]);
        await client.query(`INSERT INTO tenants (id, name, slug, status, updated_at) VALUES ($1, $2, $3, 'ACTIVE', now()) ON CONFLICT DO NOTHING`, [
          t.id,
          t.name,
          t.slug,
        ]);

        for (const ext of t.extensions) {
          const userId = fixedId('a', t.tag, ext);
          await client.query(
            `INSERT INTO users (id, tenant_id, email, password_hash, role, status, first_name, last_name, updated_at)
             VALUES ($1, $2, $3, $4, 'AGENT', 'ACTIVE', 'Dev', $5, now())
             ON CONFLICT (id) DO UPDATE SET
               email = EXCLUDED.email,
               password_hash = EXCLUDED.password_hash,
               role = EXCLUDED.role,
               status = 'ACTIVE',
               first_name = EXCLUDED.first_name,
               last_name = EXCLUDED.last_name,
               updated_at = now()`,
            [userId, t.id, `${t.slug}-${ext}@example.invalid`, passwordHash, ext],
          );
          await client.query(
            // Spec 21 §4 L-a: tenant_slug is pinned by FK to tenants(id, slug); CHECK sip_user = tenant_slug-ext.
            `INSERT INTO sip_extensions (id, tenant_id, user_id, extension_number, sip_user, tenant_slug, enabled)
             VALUES ($1, $2, $3, $4, $5, $6, true)
             ON CONFLICT (id) DO UPDATE SET
               sip_user = EXCLUDED.sip_user,
               tenant_slug = EXCLUDED.tenant_slug,
               enabled = true`,
            [fixedId('b', t.tag, ext), t.id, userId, ext, `${t.slug}-${ext}`, t.slug],
          );
        }

        // Supervisor fixture (no SIP extension).
        const supId = fixedId('a', t.tag, '9999');
        await client.query(
          `INSERT INTO users (id, tenant_id, email, password_hash, role, status, first_name, last_name, updated_at)
           VALUES ($1, $2, $3, $4, 'SUPERVISOR', 'ACTIVE', 'Dev', 'Supervisor', now())
           ON CONFLICT (id) DO UPDATE SET
             email = EXCLUDED.email,
             password_hash = EXCLUDED.password_hash,
             role = EXCLUDED.role,
             status = 'ACTIVE',
             first_name = EXCLUDED.first_name,
             last_name = EXCLUDED.last_name,
             updated_at = now()`,
          [supId, t.id, `${t.slug}-sup@example.invalid`, passwordHash],
        );

        // Tenant Admin fixture (no SIP extension; Sprint 4 task 4.10 UI & E2E).
        const adminId = fixedId('a', t.tag, '9998');
        await client.query(
          `INSERT INTO users (id, tenant_id, email, password_hash, role, status, first_name, last_name, updated_at)
           VALUES ($1, $2, $3, $4, 'ADMIN', 'ACTIVE', 'Dev', 'Admin', now())
           ON CONFLICT (id) DO UPDATE SET
             email = EXCLUDED.email,
             password_hash = EXCLUDED.password_hash,
             role = EXCLUDED.role,
             status = 'ACTIVE',
             first_name = EXCLUDED.first_name,
             last_name = EXCLUDED.last_name,
             updated_at = now()`,
          [adminId, t.id, `${t.slug}-admin@example.invalid`, passwordHash],
        );

        // Sprint 5: one dev number per tenant (9001 / 9002), a support ring group and a small flow:
        // menu (1 = agents, 2 = voicemail) -> ring group -> voicemail when nobody answers.
        const gid = fixedId('c', t.tag, '1');
        const flowId = fixedId('c', t.tag, '2');
        await client.query(
          `INSERT INTO ring_groups (id, tenant_id, name, strategy, ring_timeout_sec, acw_seconds, updated_at)
           VALUES ($1, $2, 'Support', 'RING_ALL', 20, 10, now()) ON CONFLICT (id) DO NOTHING`,
          [gid, t.id],
        );
        for (const [i, ext] of t.extensions.entries()) {
          await client.query(
            `INSERT INTO ring_group_members (tenant_id, ring_group_id, user_id, priority) VALUES ($1, $2, $3, $4)
             ON CONFLICT (ring_group_id, user_id) DO NOTHING`,
            [t.id, gid, fixedId('a', t.tag, ext), i],
          );
        }
        const pos = (n: number) => ({ x: 0, y: n * 140 });
        const flow = {
          entryNodeId: 'entry',
          nodes: [
            { id: 'entry', type: 'ENTRY', position: pos(0), data: { label: 'Incoming call' } },
            { id: 'menu', type: 'IVR_MENU', position: pos(1), data: { label: 'Main menu', promptAudio: 'tone_stream://%(400,200,440);%(400,200,660)', tries: 2, timeoutMs: 5000 } },
            { id: 'agents', type: 'RING_GROUP', position: pos(2), data: { label: 'Support', ringGroupId: gid } },
            { id: 'vm', type: 'VOICEMAIL', position: pos(3), data: { label: 'Voicemail', maxSeconds: 60 } },
          ],
          edges: [
            { id: 'e1', source: 'entry', target: 'menu', condition: 'default' },
            { id: 'e2', source: 'menu', target: 'agents', condition: '1' },
            { id: 'e3', source: 'menu', target: 'vm', condition: '2' },
            { id: 'e4', source: 'menu', target: 'agents', condition: 'timeout' },
            { id: 'e5', source: 'agents', target: 'vm', condition: 'timeout' },
          ],
        };
        await client.query(
          `INSERT INTO call_flows (id, tenant_id, name, flow_json, updated_at) VALUES ($1, $2, 'Main line', $3, now())
           ON CONFLICT (id) DO NOTHING`,
          [flowId, t.id, JSON.stringify(flow)],
        );
        await client.query(
          `INSERT INTO did_numbers (id, tenant_id, tenant_slug, number, label, call_flow_id, updated_at)
           VALUES ($1, $2, $3, $4, 'Dev main line', $5, now()) ON CONFLICT (id) DO NOTHING`,
          [fixedId('c', t.tag, '3'), t.id, t.slug, `900${t.tag}`, flowId],
        );

        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      }
      console.log(`seeded ${t.slug} (${t.id}): ${[...t.extensions.map((e) => `${t.slug}-${e}`), `${t.slug}-sup`].join(', ')}`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  // Message only: pg errors never include the connection string, and no stack is printed.
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
