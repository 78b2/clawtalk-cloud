// Seeds Sprint 3 auth/tenant/realtime/CDR test fixtures using node:crypto argon2id directly (independent of
// production PasswordHasher). Test infrastructure only.
import { argon2 as cryptoArgon2, randomBytes, randomUUID } from 'node:crypto';
import type { TenantId } from '../../src/database/tenant-id.js';
import { asOwner, insertExtension, insertTenant, insertUser, type PgPool } from './db.js';
import { TEST_USER_PASSWORD } from './env.js';

function hashPasswordIndependent(password: string): Promise<string> {
  const nonce = randomBytes(16);
  return new Promise((resolve, reject) => {
    cryptoArgon2('argon2id', { message: password, nonce, memory: 19456, passes: 2, parallelism: 1, tagLength: 32 }, (err, derived) => {
      if (err) return reject(err);
      const s = nonce.toString('base64').replace(/=+$/, '');
      const t = derived.toString('base64').replace(/=+$/, '');
      resolve(`$argon2id$v=19$m=19456,t=2,p=1$${s}$${t}`);
    });
  });
}

export interface AuthUserFixture {
  id: string;
  email: string;
  role: 'AGENT' | 'SUPERVISOR' | 'ADMIN' | 'SUPER_ADMIN';
  extension: string | null;
  sipUser: string | null;
}

export interface AuthTenantFixture {
  id: TenantId;
  slug: string;
  agent1: AuthUserFixture;
  agent2: AuthUserFixture;
  supervisor: AuthUserFixture;
  admin: AuthUserFixture;
  superAdmin: AuthUserFixture;
  invited: AuthUserFixture;
  disabledExtAgent: AuthUserFixture;
}

export interface AuthFixtures {
  A: AuthTenantFixture;
  B: AuthTenantFixture;
  password: string;
  passwordHash: string;
}

async function seedTenant(owner: PgPool, slug: string, passwordHash: string): Promise<AuthTenantFixture> {
  const tid = randomUUID() as TenantId;
  const u = (local: string, role: AuthUserFixture['role'], extension: string | null = null): AuthUserFixture => ({
    id: randomUUID(),
    email: `${slug}-${local}@example.invalid`,
    role,
    extension,
    sipUser: extension ? `${slug}-${extension}` : null,
  });

  const tenant: AuthTenantFixture = {
    id: tid,
    slug,
    agent1: u('1001', 'AGENT', '1001'),
    agent2: u('1002', 'AGENT', '1002'),
    supervisor: u('sup', 'SUPERVISOR'),
    admin: u('admin', 'ADMIN'),
    superAdmin: u('super', 'SUPER_ADMIN'),
    invited: u('invited', 'AGENT'),
    disabledExtAgent: u('1003', 'AGENT', '1003'),
  };

  await asOwner(owner, tid, async (c) => {
    await insertTenant(c, { id: tid, slug, name: `Tenant ${slug}` });
    for (const user of [tenant.agent1, tenant.agent2, tenant.supervisor, tenant.admin, tenant.superAdmin, tenant.disabledExtAgent]) {
      await insertUser(c, {
        id: user.id,
        tenantId: tid,
        email: user.email,
        passwordHash,
        role: user.role,
        firstName: slug,
        lastName: user.role,
      });
    }
    await insertUser(c, {
      id: tenant.invited.id,
      tenantId: tid,
      email: tenant.invited.email,
      passwordHash,
      role: 'AGENT',
      status: 'INVITED',
      firstName: slug,
      lastName: 'INVITED',
    });
    for (const [user, enabled] of [
      [tenant.agent1, true],
      [tenant.agent2, true],
      [tenant.disabledExtAgent, false],
    ] as const) {
      await insertExtension(c, {
        id: randomUUID(),
        tenantId: tid,
        userId: user.id,
        extensionNumber: user.extension!,
        sipUser: user.sipUser!,
        tenantSlug: slug,
        enabled,
      });
    }
  });

  return tenant;
}

/**
 * Inserts a live `auth_sessions` row (as the owner, inside the tenant) and returns its id. L1: the AuthGuard only
 * accepts a token whose `sid` is a live session of its `sub`, so guard tests that mint tokens directly need one.
 * Suites with Redis should prefer a real `POST /auth/login`.
 */
export async function insertLiveSession(owner: PgPool, tenantId: string, userId: string): Promise<string> {
  const sid = randomUUID();
  await asOwner(owner, tenantId, (c) =>
    c.query(`INSERT INTO auth_sessions (id, tenant_id, user_id, absolute_expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, [
      sid,
      tenantId,
      userId,
    ]),
  );
  return sid;
}

/** Tenant slugs and extension numbers `seedAuthFixtures` creates (agent1, agent2, disabledExtAgent). */
export const AUTH_FIXTURE_SLUGS = ['devtest', 'devother'] as const;
export const AUTH_FIXTURE_EXTENSIONS = ['1001', '1002', '1003'] as const;

/** Every SIP User the auth fixtures own: the only ones a test can make the API revoke. */
export const AUTH_FIXTURE_SIP_USERS: readonly string[] = AUTH_FIXTURE_SLUGS.flatMap((s) => AUTH_FIXTURE_EXTENSIONS.map((e) => `${s}-${e}`));

/**
 * The exact `revoked:<sipUser>` keys a logout/reuse of an auth fixture can write. Tests delete THESE, never a
 * `revoked:` SCAN pattern: the shared dev Redis also holds the smoke suite's random `revoked:devtest-NNNNNN` keys
 * (tests/repo/redis-cleanup.test.ts enforces this).
 */
export const AUTH_FIXTURE_REVOCATION_KEYS: readonly string[] = AUTH_FIXTURE_SIP_USERS.map((u) => `revoked:${u}`);

export async function seedAuthFixtures(owner: PgPool, password = TEST_USER_PASSWORD): Promise<AuthFixtures> {
  const passwordHash = await hashPasswordIndependent(password);
  return {
    A: await seedTenant(owner, AUTH_FIXTURE_SLUGS[0], passwordHash),
    B: await seedTenant(owner, AUTH_FIXTURE_SLUGS[1], passwordHash),
    password,
    passwordHash,
  };
}
