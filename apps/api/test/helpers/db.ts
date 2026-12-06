// Owner/app pg pools, truncate-as-owner reset, tenant A/B seeder (as owner via set_config), error matchers.
// Test infrastructure only — never imported by src/.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect } from 'vitest';
import type { TenantId } from '../../src/database/tenant-id.js';
import { TEST_DATABASE_MIGRATE_URL, TEST_DATABASE_URL } from './env.js';

const { Pool } = pg;
export type PgPool = InstanceType<typeof Pool>;
export type PgClient = pg.PoolClient;

/** Pool connected as `azid_owner` (TEST_DATABASE_MIGRATE_URL). */
export function ownerPool(max = 2): PgPool {
  return new Pool({ connectionString: TEST_DATABASE_MIGRATE_URL, max });
}

/** Pool connected as `azid_app` (TEST_DATABASE_URL). */
export function appPool(max = 2): PgPool {
  return new Pool({ connectionString: TEST_DATABASE_URL, max });
}

/** Truncates every public table except `_prisma_migrations`, as the owner (TRUNCATE is not subject to RLS). */
export async function resetDb(owner: PgPool): Promise<void> {
  const { rows } = await owner.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND c.relname <> '_prisma_migrations'`,
  );
  if (rows.length === 0) throw new Error('no tables in azidtalk_test — did `prisma migrate deploy` run?');
  const list = rows.map((r) => `"public"."${r.relname.replace(/"/g, '""')}"`).join(', ');
  await owner.query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}

/**
 * Runs `fn` in a transaction on a single owner connection with `app.current_tenant_id` set
 * transaction-locally (or left unset when `tenantId` is null). FORCE RLS applies to the owner too.
 */
export async function asOwner<T>(owner: PgPool, tenantId: string | null, fn: (c: PgClient) => Promise<T>): Promise<T> {
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    if (tenantId !== null) await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export interface SeedUser {
  id: string;
  email: string;
  firstName: string;
}
export interface SeedExtension {
  id: string;
  userId: string;
  extensionNumber: string;
  sipUser: string;
}
export interface SeedTenant {
  /** Branded (spec 20 start task): seeded ids are UUIDs by construction. */
  id: TenantId;
  slug: string;
  name: string;
  /** Users that own an extension (one each). */
  users: SeedUser[];
  extensions: SeedExtension[];
  /** A user with no extension, so a new extension row for it is valid apart from the property under test. */
  spare: SeedUser;
}
export interface Seed {
  A: SeedTenant;
  B: SeedTenant;
}

export async function insertTenant(c: PgClient, t: { id: string; slug: string; name: string }): Promise<void> {
  await c.query(`INSERT INTO tenants (id, name, slug, updated_at) VALUES ($1, $2, $3, now())`, [t.id, t.name, t.slug]);
}

export async function insertUser(
  c: PgClient,
  u: {
    id: string;
    tenantId: string;
    email: string;
    firstName?: string;
    lastName?: string;
    /** Sprint 3: a real PHC string when the test logs in; defaults to a non-hash. */
    passwordHash?: string;
    role?: 'SUPER_ADMIN' | 'ADMIN' | 'SUPERVISOR' | 'AGENT';
    status?: 'ACTIVE' | 'INVITED' | 'SUSPENDED';
  },
): Promise<void> {
  await c.query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, role, status, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::"UserRole", $8::"UserStatus", now())`,
    [
      u.id,
      u.tenantId,
      u.email,
      u.passwordHash ?? 'not-a-real-hash',
      u.firstName ?? 'First',
      u.lastName ?? 'Last',
      u.role ?? 'AGENT',
      u.status ?? 'ACTIVE',
    ],
  );
}

/**
 * Sprint 3 (L-a): `sip_user` must be `<tenant_slug>-<extension_number>` and `(tenant_id, tenant_slug)` must match
 * `tenants(id, slug)`. `tenantSlug` defaults to the part of `sipUser` before the last `-`, so a test that wants a
 * mismatch (23514) or a wrong slug (23503) passes it explicitly.
 */
export async function insertExtension(
  c: PgClient,
  e: { id: string; tenantId: string; userId: string; extensionNumber: string; sipUser: string; tenantSlug?: string; enabled?: boolean },
): Promise<void> {
  const slug = e.tenantSlug ?? e.sipUser.slice(0, Math.max(0, e.sipUser.lastIndexOf('-')));
  await c.query(
    `INSERT INTO sip_extensions (id, tenant_id, user_id, extension_number, sip_user, tenant_slug, enabled)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [e.id, e.tenantId, e.userId, e.extensionNumber, e.sipUser, slug, e.enabled ?? true],
  );
}

async function seedOne(owner: PgPool, key: 'a' | 'b'): Promise<SeedTenant> {
  const t: SeedTenant = {
    id: randomUUID() as TenantId,
    slug: `tenant${key}`,
    name: `Tenant ${key.toUpperCase()}`,
    users: [],
    extensions: [],
    spare: { id: randomUUID(), email: `${key}spare@tenant${key}.test`, firstName: `${key.toUpperCase()}spare` },
  };
  for (const n of [1, 2]) {
    const user: SeedUser = { id: randomUUID(), email: `${key}${n}@tenant${key}.test`, firstName: `${key.toUpperCase()}${n}` };
    t.users.push(user);
    t.extensions.push({ id: randomUUID(), userId: user.id, extensionNumber: `100${n}`, sipUser: `tenant${key}-100${n}` });
  }
  await asOwner(owner, t.id, async (c) => {
    await insertTenant(c, t);
    for (const u of [...t.users, t.spare]) await insertUser(c, { ...u, tenantId: t.id });
    for (const e of t.extensions) await insertExtension(c, { ...e, tenantId: t.id });
  });
  return t;
}

/** All user ids of a seeded tenant (incl. the spare). */
export const userIds = (t: SeedTenant) => [...t.users.map((u) => u.id), t.spare.id].sort();
export const extensionIds = (t: SeedTenant) => t.extensions.map((e) => e.id).sort();

/** Seeds tenants A and B (3 users, 2 of them with an extension) as the owner, through `set_config`. */
export async function seedTenants(owner: PgPool): Promise<Seed> {
  return { A: await seedOne(owner, 'a'), B: await seedOne(owner, 'b') };
}

// ---------------------------------------------------------------------------------------------
// Error matching. Prisma 7 + @prisma/adapter-pg wraps pg errors in different shapes (P2002/P2003,
// DriverAdapterError with cause.originalCode, …), so match on the SQLSTATE anywhere in the error
// tree, or on the matching Postgres/Prisma message.
// ---------------------------------------------------------------------------------------------
const SQLSTATE_TEXT: Record<string, RegExp> = {
  '42501': /row-level security|permission denied|insufficient.?privilege/i,
  '23505': /duplicate key|unique constraint|P2002/i,
  '23514': /check constraint/i,
  '23503': /foreign key|P2003/i,
  '22P02': /invalid input syntax for type uuid/i,
};

export function errorText(err: unknown): string {
  const seen = new Set<unknown>();
  const parts: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 6 || v === null || v === undefined || seen.has(v)) return;
    if (typeof v === 'string' || typeof v === 'number') {
      parts.push(String(v));
      return;
    }
    if (typeof v !== 'object') return;
    seen.add(v);
    if (v instanceof Error) parts.push(v.name, v.message);
    for (const key of Object.getOwnPropertyNames(v)) {
      if (key === 'stack') continue;
      walk((v as Record<string, unknown>)[key], depth + 1);
    }
  };
  walk(err, 0);
  return parts.join(' | ');
}

export function hasSqlState(err: unknown, code: string): boolean {
  const text = errorText(err);
  return new RegExp(`\\b${code}\\b`).test(text) || (SQLSTATE_TEXT[code]?.test(text) ?? false);
}

/** Asserts the promise rejects with the given SQLSTATE; returns the error. */
export async function expectSqlState(p: Promise<unknown>, code: string): Promise<unknown> {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err, `expected rejection with SQLSTATE ${code}, but it resolved`).toBeDefined();
  expect(hasSqlState(err, code), `expected SQLSTATE ${code}, got: ${errorText(err).slice(0, 500)}`).toBe(true);
  return err;
}
