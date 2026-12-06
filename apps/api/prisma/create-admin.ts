// First administrator for a new installation: `pnpm --filter @azidtalk/api admin:create`.
// Creates one workspace (tenant) and its first ADMIN user. Run it once per workspace.
// Connects with DATABASE_MIGRATE_URL (owner role). The rows are written inside a transaction with
// `app.current_tenant_id` set transaction-locally, so FORCE RLS applies.
// Values come from ADMIN_EMAIL, ADMIN_PASSWORD and ADMIN_WORKSPACE when they are set; otherwise the command asks.
// Executed directly by Node's built-in type stripping: erasable TypeScript only.
import { randomBytes, randomUUID } from 'node:crypto';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import pg from 'pg';
import { PasswordHasher } from '../src/modules/auth/password-hasher.ts';

const MIN_PASSWORD_LENGTH = 12;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Tenant slugs must match ^[a-z0-9]{3,20}$ (database check). Build one from the workspace name plus random characters. */
function slugFromName(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
  const prefix = base.length >= 3 ? base : `ws${base}`;
  return `${prefix}${randomBytes(3).toString('hex')}`.slice(0, 20);
}

async function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({ input, output });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_MIGRATE_URL;
  if (!url) {
    throw new Error('DATABASE_MIGRATE_URL is not set. Run the quick start first (see docs/getting-started.md).');
  }

  let email = process.env.ADMIN_EMAIL?.trim() ?? '';
  let password = process.env.ADMIN_PASSWORD ?? '';
  let workspace = process.env.ADMIN_WORKSPACE?.trim() ?? '';
  let firstName = process.env.ADMIN_FIRST_NAME?.trim() ?? '';
  let lastName = process.env.ADMIN_LAST_NAME?.trim() ?? '';

  if (!email) email = await prompt('Admin email: ');
  if (!EMAIL_RE.test(email) || email.length > 255) throw new Error('That does not look like an email address.');
  if (!workspace) workspace = await prompt('Company or workspace name: ');
  if (workspace.length < 1 || workspace.length > 128) throw new Error('The workspace name must be 1 to 128 characters.');
  if (!firstName) firstName = await prompt('Your first name: ');
  if (!lastName) lastName = await prompt('Your last name: ');
  if (!firstName || !lastName || firstName.length > 64 || lastName.length > 64) {
    throw new Error('First and last name are required (up to 64 characters each).');
  }
  if (!password) password = await prompt(`Password (at least ${MIN_PASSWORD_LENGTH} characters): `);
  if (password.length < MIN_PASSWORD_LENGTH || password.length > 1024) {
    throw new Error(`The password must be ${MIN_PASSWORD_LENGTH} to 1024 characters.`);
  }

  const tenantId = randomUUID();
  const userId = randomUUID();
  const slug = slugFromName(workspace);
  const passwordHash = await new PasswordHasher().hash(password);

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
    await client.query(`INSERT INTO tenants (id, name, slug, status, updated_at) VALUES ($1, $2, $3, 'ACTIVE', now())`, [
      tenantId,
      workspace,
      slug,
    ]);
    await client.query(
      `INSERT INTO users (id, tenant_id, email, password_hash, role, status, first_name, last_name, updated_at)
       VALUES ($1, $2, $3, $4, 'ADMIN', 'ACTIVE', $5, $6, now())`,
      [userId, tenantId, email.toLowerCase(), passwordHash, firstName, lastName],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === '23505') {
      throw new Error('That email address already has an account. Use a different email, or sign in with the existing one.');
    }
    throw err;
  } finally {
    await client.end();
  }

  process.stdout.write(`\nAdministrator created.\n  Workspace: ${workspace}\n  Email:     ${email.toLowerCase()}\n`);
  process.stdout.write('Sign in at http://localhost:3000/login with this email and password.\n');
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`\nCould not create the administrator: ${message}\n`);
  process.exit(1);
});
