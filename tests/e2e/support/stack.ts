// Server-side probes for the E2E suite (spec 20 §10.4). Everything runs through `docker compose exec -T`
// from the repo root, so COMPOSE_FILE / COMPOSE_PROJECT_NAME come from the root `.env` (dev) or the job env (CI).
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runCmd(cmd: string, args: string[], timeoutMs = 60_000, env?: NodeJS.ProcessEnv): Promise<CmdResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd: repoRoot, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: env ?? process.env },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

export const compose = (args: string[], timeoutMs = 120_000, env?: NodeJS.ProcessEnv): Promise<CmdResult> =>
  runCmd('docker', ['compose', ...args], timeoutMs, env);

export async function composeExec(service: string, cmd: string[], timeoutMs = 30_000): Promise<string> {
  const r = await compose(['exec', '-T', service, ...cmd], timeoutMs);
  if (r.code !== 0) {
    throw new Error(`docker compose exec ${service} ${cmd.join(' ')} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout;
}

// ---------- FreeSWITCH ----------

export interface FsChannel {
  uuid: string;
  name?: string;
  dest?: string;
  callstate?: string;
  read_codec?: string;
  write_codec?: string;
  read_rate?: string;
  [k: string]: unknown;
}

/** `fs_cli -x 'show channels as json'` (spec 20 §10.4; fs_cli reads its own conf, no `-p`, D11). */
export async function fsChannels(): Promise<FsChannel[]> {
  const out = await composeExec('freeswitch', ['fs_cli', '-x', 'show channels as json']);
  const text = out.trim();
  // FS prints "0 total." or an empty object when there are no rows in some builds.
  if (text === '' || /^0 total\.?$/.test(text)) return [];
  const parsed = JSON.parse(text) as { row_count?: number; rows?: FsChannel[] };
  return parsed.rows ?? [];
}

export async function fsCallsCount(): Promise<number> {
  const out = await composeExec('freeswitch', ['fs_cli', '-x', 'show calls count']);
  const m = /(\d+)\s+total/.exec(out);
  if (!m) throw new Error(`unexpected 'show calls count' output: ${out}`);
  return Number(m[1]);
}

export async function fsUuidKill(uuid: string): Promise<string> {
  return composeExec('freeswitch', ['fs_cli', '-x', `uuid_kill ${uuid}`]);
}

/** AZID_STATS lines written by the 9196/9197 `api_hangup_hook` (spec 20 §7), read from the container log. */
export async function fsAzidStats(uuid: string, sinceIso: string): Promise<{ in: number; out: number } | undefined> {
  const r = await compose(['logs', '--no-color', '--since', sinceIso, 'freeswitch']);
  const re = new RegExp(`AZID_STATS ${uuid} in=(\\d+) out=(\\d+)`);
  const m = re.exec(r.stdout);
  return m ? { in: Number(m[1]), out: Number(m[2]) } : undefined;
}

// ---------- rtpengine ----------

export async function rtpengineSessionCount(): Promise<number> {
  const out = await composeExec('rtpengine', ['rtpengine-ctl', 'list', 'numsessions']);
  const m = /Current sessions own:\s*(\d+)/.exec(out);
  if (!m) throw new Error(`unexpected 'rtpengine-ctl list numsessions' output: ${out}`);
  return Number(m[1]);
}

/**
 * Per-session detail [U: output format, spec 20 §13]. Returns the raw text of `list sessions <callid>` (ids from `list sessions all` lines `ID:  <callid> | del:n | ...`)
 * for every live session, so callers can assert on both interfaces (edge 10.0.20.20, voice 10.0.10.20).
 */
export interface RtpenginePort {
  local: string;
  remote: string;
  packets: number;
}

/** Port lines of a `list sessions <callid>` dump: `Port 10.0.10.20:30062 <> 10.0.10.11:16400, SSRC 0, N p, N b, …`. */
export function rtpenginePorts(detail: string): RtpenginePort[] {
  return [...detail.matchAll(/^[\s-]*Port\s+(\S+)\s+<>\s+(\S+?),\s*SSRC\s+[^,]*,\s*(\d+)\s+p\b/gm)].map((m) => ({
    local: m[1]!,
    remote: m[2]!,
    packets: Number(m[3]),
  }));
}

export async function rtpengineSessionDetails(): Promise<string[]> {
  const list = await composeExec('rtpengine', ['rtpengine-ctl', 'list', 'sessions', 'all']);
  const ids = [...list.matchAll(/^ID:\s*(\S+)/gm)].map((m) => m[1]!);
  const details: string[] = [];
  for (const id of ids) details.push(await composeExec('rtpengine', ['rtpengine-ctl', 'list', 'sessions', id]));
  return details;
}

// ---------- Kamailio ----------

export async function kamUlDump(): Promise<string> {
  return composeExec('kamailio', ['kamcmd', 'ul.dump']);
}

export async function restartKamailio(): Promise<void> {
  const r = await compose(['restart', 'kamailio'], 180_000);
  if (r.code !== 0) throw new Error(`docker compose restart kamailio failed: ${r.stderr}`);
}

/** True when usrloc holds at least one contact for `aor` (use_domain=0, so the AoR is the bare SIP User). */
export const ulHasAor = (dump: string, aor: string): boolean => new RegExp(`^\\s*AoR:\\s*${aor}\\s*$`, 'm').test(dump);

/**
 * Drops every usrloc contact of `aor` (spec 21 §11.4 setup). Bindings left by earlier scenarios' closed contexts live
 * up to `max_expires` (300 s); without this, "the binding is gone" could never be asserted. A missing AoR is fine.
 */
export async function kamUlRm(aor: string): Promise<void> {
  await compose(['exec', '-T', 'kamailio', 'kamcmd', 'ul.rm', 'location', aor]);
}

// ---------- FreeSWITCH lifecycle (scenario 14) ----------

export async function restartFreeswitch(): Promise<void> {
  const r = await compose(['restart', 'freeswitch'], 300_000);
  if (r.code !== 0) throw new Error(`docker compose restart freeswitch failed: ${r.stderr}`);
  await waitFor(
    'freeswitch healthy again',
    () => serviceHealth('freeswitch'),
    (h) => h === 'healthy',
    240_000,
    2_000,
  );
}

export async function serviceHealth(service: string): Promise<string> {
  const r = await compose(['ps', '--format', 'json', service]);
  const row = r.stdout
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .flatMap((l) => {
      const v = JSON.parse(l) as unknown;
      return (Array.isArray(v) ? v : [v]) as Array<{ Service?: string; State?: string; Health?: string }>;
    })
    .find((x) => x.Service === service);
  return row?.State !== 'running' ? (row?.State ?? 'missing') : row.Health || 'running';
}

// ---------- Redis (spec 21 §11.4: flush `rl:*` before each test; read the F5 cutoff) ----------

/**
 * `redis-cli` as the API's `azid_api` ACL user. The password reaches the container through REDISCLI_AUTH, passed by
 * name (`-e REDISCLI_AUTH`), so it never appears on any argv.
 */
async function redis(script: string): Promise<string> {
  const pw = envValue('REDIS_API_PASSWORD');
  if (!pw) throw new Error('REDIS_API_PASSWORD is not set (job env or root .env)');
  const r = await compose(['exec', '-T', '-e', 'REDISCLI_AUTH', 'redis', 'sh', '-c', script], 30_000, {
    ...process.env,
    REDISCLI_AUTH: pw,
  });
  if (r.code !== 0) throw new Error(`redis-cli failed (exit ${r.code}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

const RCLI = 'redis-cli --user azid_api --no-auth-warning';

/** Deletes every rate-limit key (`rl:*`: login, refresh and WS-handshake windows). KEYS is @dangerous, so SCAN. */
export async function flushRateLimits(): Promise<void> {
  await redis(`${RCLI} --scan --pattern 'rl:*' | xargs -r ${RCLI} DEL >/dev/null`);
}

/**
 * The dev-seed SIP Users (apps/api/prisma/seed-dev.ts: devtest/devother x 1001/1002) whose cutoffs E2E logouts write.
 * Mirrors FIXTURE_AORS in app.ts; kept here so this module stays free of Playwright page helpers.
 */
const E2E_REVOCATION_KEYS = ['devtest-1001', 'devtest-1002', 'devother-1001', 'devother-1002'].map((u) => `revoked:${u}`);

/**
 * Deletes the dev-seed fixtures' revocation cutoffs between E2E scenarios, by EXACT key. Never a `revoked:` SCAN
 * pattern: that would also delete the smoke suite's random `revoked:devtest-NNNNNN` keys (repo/redis-cleanup.test.ts).
 */
export async function flushTestRevocations(): Promise<void> {
  await redis(`${RCLI} DEL ${E2E_REVOCATION_KEYS.join(' ')} >/dev/null`);
}

/** GET of one key; `null` when missing. Keys are fixed strings built by the suite (no shell metacharacters). */
export async function redisGet(key: string): Promise<string | null> {
  if (!/^[a-z0-9:_-]+$/.test(key)) throw new Error(`unsafe redis key ${key}`);
  const out = (await redis(`${RCLI} --raw GET '${key}'`)).replace(/\r?\n$/, '');
  return out === '' ? null : out;
}

// ---------- PostgreSQL (dev database, as the `postgres` superuser through the container's local socket) ----------

function devDbName(): string {
  const url = envValue('DATABASE_URL');
  const name = url ? new URL(url).pathname.replace(/^\//, '') : '';
  return name || 'azidtalk';
}

/** Runs one statement; superuser bypasses RLS, which these fixtures need (tenant status, session expiry, CDR reads). */
export async function psql(sql: string): Promise<string> {
  const r = await compose([
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'postgres',
    '-d',
    devDbName(),
    '-At',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    sql,
  ]);
  if (r.code !== 0) throw new Error(`psql failed (exit ${r.code}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

/** Rows of a SELECT as JSON objects (column names as written in `sql`). */
export async function psqlRows<T = Record<string, unknown>>(sql: string): Promise<T[]> {
  const out = await psql(`SELECT coalesce(json_agg(q), '[]'::json) FROM (${sql}) q`);
  return JSON.parse(out.trim() || '[]') as T[];
}

export interface CdrRow {
  call_id: string;
  leg_uuid: string;
  leg: 'A' | 'B';
  tenant_slug: string;
  sip_user: string | null;
  destination_number: string | null;
  disposition: string;
  billsec: number;
  started_at: string;
}

/** CDRs started at or after `sinceIso`, joined to the tenant slug, oldest first. */
export function cdrsSince(sinceIso: string): Promise<CdrRow[]> {
  if (Number.isNaN(Date.parse(sinceIso))) throw new Error(`bad timestamp ${sinceIso}`);
  return psqlRows<CdrRow>(
    `SELECT c.call_id, c.leg_uuid, c.leg, t.slug AS tenant_slug, c.sip_user, c.destination_number, c.disposition::text AS disposition,
            c.billsec, c.started_at FROM cdrs c JOIN tenants t ON t.id = c.tenant_id
      WHERE c.started_at >= '${sinceIso}'::timestamptz ORDER BY c.started_at, c.leg`,
  );
}

export async function setTenantStatus(slug: 'devtest' | 'devother', status: 'ACTIVE' | 'SUSPENDED'): Promise<void> {
  await psql(`UPDATE tenants SET status = '${status}' WHERE slug = '${slug}'`);
}

/** Moves one Session past its absolute expiry (scenario "session expiry"). `sid` comes from the access JWT. */
export async function expireSession(sid: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(sid)) throw new Error(`bad session id ${sid}`);
  await psql(`UPDATE auth_sessions SET absolute_expires_at = now() - interval '1 second' WHERE id = '${sid}'`);
}

// ---------- env (job env in CI, root .env locally) ----------

let dotenv: Map<string, string> | undefined;

/** process.env first (CI exports .env into the job env), else the root `.env`. Never logged. */
export function envValue(key: string): string | undefined {
  if (process.env[key]) return process.env[key];
  if (!dotenv) {
    dotenv = new Map();
    const file = path.join(repoRoot, '.env');
    if (existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
        if (m) dotenv.set(m[1]!, m[2]!);
      }
    }
  }
  return dotenv.get(key) || undefined;
}

// ---------- polling ----------

export async function waitFor<T>(
  what: string,
  probe: () => Promise<T>,
  ok: (v: T) => boolean,
  timeoutMs: number,
  intervalMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      last = await probe();
      if (ok(last)) return last;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `timed out after ${timeoutMs} ms waiting for ${what}; last value: ${JSON.stringify(last)}${lastErr ? `; last error: ${String(lastErr)}` : ''}`,
  );
}

/** No leftover media or channels: the invariant every scenario ends on. */
export async function expectNoLeftovers(timeoutMs = 5_000): Promise<void> {
  await waitFor('FS channel count 0', fsChannels, (c) => c.length === 0, timeoutMs);
  await waitFor('rtpengine session count 0', rtpengineSessionCount, (n) => n === 0, timeoutMs);
}
