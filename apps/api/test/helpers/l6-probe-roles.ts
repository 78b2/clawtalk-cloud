// L6 probe roles (bootstrap.int.test.ts): the role-membership check is proven by granting a role to `azid_app` as the
// postgres superuser. A run killed between GRANT and its `finally` would leave `azid_app` a member of something,
// which makes every later API start refuse (and, for `azid_owner`, silently widens `azid_app`). Three layers stop
// that: the test's own `finally`, a synchronous `exit` handler while a probe is live, and a sweep in the int
// project's globalSetup/teardown (test/int/global-setup.ts) that runs under the stack lock.
// Test infrastructure only.
import { execFile, spawnSync } from 'node:child_process';
import { repoRoot } from './env.js';

/** Every probe role is named `${L6_PROBE_PREFIX}<8 hex>`; the sweep removes anything with this prefix. */
export const L6_PROBE_PREFIX = 'azid_l6_probe_';
export const L6_PROBE_RE = /^azid_l6_probe_[0-9a-f]{8}$/;

const psqlArgs = (sql: string) => [
  'compose',
  'exec',
  '-T',
  'postgres',
  'psql',
  '-U',
  'postgres',
  '-d',
  'postgres',
  '-v',
  'ON_ERROR_STOP=1',
  '-tAc',
  // One line: a Windows command line with embedded newlines is fragile.
  sql.replace(/\s+/g, ' ').trim(),
];

/** Runs SQL as the `postgres` superuser inside the compose postgres container (container-local socket auth). */
export function superuserSql(sql: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('docker', psqlArgs(sql), { cwd: repoRoot, timeout: 30_000, windowsHide: true }, (err, stdout, stderr) =>
      err ? reject(new Error(`superuser psql failed (${sql}): ${stderr || err.message}`)) : resolve(String(stdout)),
    );
  });
}

/** Synchronous variant for `process.on('exit')`, where no async work can run. Never throws. */
function superuserSqlSync(sql: string): boolean {
  try {
    const r = spawnSync('docker', psqlArgs(sql), { cwd: repoRoot, timeout: 30_000, windowsHide: true, encoding: 'utf8' });
    return r.status === 0;
  } catch {
    return false;
  }
}

// Revokes from `azid_app` every probe role and `azid_owner` (the two things the L6 test grants), then drops every
// probe role. Idempotent, one statement, safe when nothing is left over.
const SWEEP_SQL = `DO $sweep$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT g.rolname FROM pg_auth_members m
      JOIN pg_roles g ON g.oid = m.roleid
      JOIN pg_roles u ON u.oid = m.member
     WHERE u.rolname = 'azid_app' AND (g.rolname LIKE 'azid\\_l6\\_probe\\_%' OR g.rolname = 'azid_owner')
  LOOP
    EXECUTE format('REVOKE %I FROM azid_app', r.rolname);
  END LOOP;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname LIKE 'azid\\_l6\\_probe\\_%' LOOP
    EXECUTE format('DROP ROLE %I', r.rolname);
  END LOOP;
END
$sweep$`;

const LEFTOVER_SQL = `SELECT coalesce(string_agg(rolname, ',' ORDER BY rolname), '') FROM pg_roles WHERE rolname LIKE 'azid\\_l6\\_probe\\_%'`;
const APP_MEMBERSHIPS_SQL = `SELECT coalesce(string_agg(g.rolname, ',' ORDER BY g.rolname), '') FROM pg_auth_members m
  JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'azid_app'`;

const list = (out: string) =>
  out
    .trim()
    .split(',')
    .filter((s) => s !== '');

/** Names of probe roles that currently exist. */
export async function leftoverL6ProbeRoles(): Promise<string[]> {
  return list(await superuserSql(LEFTOVER_SQL));
}

/** Roles `azid_app` is currently a member of (must be empty: spec 19 L6). */
export async function azidAppMemberships(): Promise<string[]> {
  return list(await superuserSql(APP_MEMBERSHIPS_SQL));
}

/**
 * Removes stray probe roles and the L6 test's grants from `azid_app`. Returns what it found before sweeping
 * (probe roles, and `azid_app` memberships in probe roles or `azid_owner`).
 */
export async function sweepL6ProbeRoles(): Promise<{ roles: string[]; memberships: string[] }> {
  const roles = await leftoverL6ProbeRoles();
  const memberships = (await azidAppMemberships()).filter((r) => r === 'azid_owner' || r.startsWith(L6_PROBE_PREFIX));
  if (roles.length > 0 || memberships.length > 0) await superuserSql(SWEEP_SQL);
  return { roles, memberships };
}

/**
 * Registers a synchronous `exit` cleanup for one live probe (process.exit from a cancelled/timed-out worker skips
 * `finally`). Returns the unregister function; call it from `finally` after the async cleanup ran.
 */
export function guardL6ProbeOnExit(): () => void {
  const onExit = () => {
    superuserSqlSync(SWEEP_SQL);
  };
  process.once('exit', onExit);
  return () => {
    process.removeListener('exit', onExit);
  };
}
