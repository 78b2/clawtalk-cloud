import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAllDocuments } from 'yaml';

/** Absolute path of the repository root (tests/helpers/ -> ../..). */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const fromRoot = (...segments: string[]): string => path.join(repoRoot, ...segments);

/** Reads a repo file as UTF-8. Throws ENOENT (a clear red reason) when it doesn't exist. */
export function readRepoFile(...segments: string[]): string {
  return readFileSync(fromRoot(...segments), 'utf8');
}

/** Env-lockfile importer groups (pnpm 12's leading `pnpm-lock.yaml` document), not project dependencies. */
const ENV_LOCKFILE_GROUPS = new Set(['configDependencies', 'packageManagerDependencies']);

/**
 * True for the pnpm 12 env-lockfile document: it has `importers`, but every importer only carries
 * `configDependencies` / `packageManagerDependencies` (and no `settings`).
 */
function isEnvLockfile(v: Record<string, unknown>): boolean {
  const importers = v['importers'];
  if (!importers || typeof importers !== 'object') return false;
  return Object.values(importers as Record<string, unknown>).every(
    (groups) => !!groups && typeof groups === 'object' && Object.keys(groups).every((g) => ENV_LOCKFILE_GROUPS.has(g)),
  );
}

/**
 * Parses a repo YAML file. Multi-document files are supported for `pnpm-lock.yaml`: pnpm 12 writes an
 * env-lockfile document (`importers['.'].packageManagerDependencies`) first, then the real lockfile. Both
 * have `importers`, so the env-lockfile document is excluded explicitly and exactly one real lockfile
 * document must remain.
 */
export function readRepoYaml<T = unknown>(...segments: string[]): T {
  const docs = parseAllDocuments(readRepoFile(...segments));
  const list = Array.isArray(docs) ? docs : [docs];
  for (const d of list) {
    if (d.errors.length > 0) throw d.errors[0];
  }
  const values = list.map((d) => d.toJS() as unknown);
  if (values.length <= 1) return values[0] as T;
  const lockfiles = values.filter(
    (v): v is Record<string, unknown> => !!v && typeof v === 'object' && 'importers' in v && !isEnvLockfile(v as Record<string, unknown>),
  );
  if (lockfiles.length !== 1) {
    throw new Error(
      `${segments.join('/')} has ${values.length} YAML documents; expected exactly one project lockfile ` +
        `(with \`importers\`, not the env lockfile) but found ${lockfiles.length}`,
    );
  }
  return lockfiles[0] as T;
}

export function readRepoJson<T = unknown>(...segments: string[]): T {
  return JSON.parse(readRepoFile(...segments)) as T;
}

export function repoFileExists(...segments: string[]): boolean {
  return existsSync(fromRoot(...segments));
}

/** Recursively lists files under `dir` (absolute), skipping node_modules and dot-dirs. */
export function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

export function isDir(p: string): boolean {
  return existsSync(p) && statSync(p).isDirectory();
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** execFile wrapper that never throws on non-zero exit; resolves with the exit code. */
export function run(
  file: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string; shell?: boolean } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      {
        cwd: opts.cwd ?? repoRoot,
        env: opts.env ?? process.env,
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        shell: opts.shell ?? false,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        let code = 0;
        if (error) {
          const e = error as NodeJS.ErrnoException & { code?: number | string };
          code = typeof e.code === 'number' ? e.code : 1;
          if (e.code === 'ENOENT') stderr = `${stderr}\n${file}: command not found`;
        }
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

/** pnpm via execFile; on Windows pnpm is a .cmd shim, which needs a shell. Args must be plain tokens. */
export async function runPnpm(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
  const win = process.platform === 'win32';
  const res = await run(win ? 'pnpm.cmd' : 'pnpm', args, { ...opts, shell: win });
  if (
    res.code !== 0 &&
    /not recognized|command not found|ENOENT/i.test(res.stderr) &&
    args[0] === '--filter' &&
    args[1] === '@azidtalk/web' &&
    args.length === 3
  ) {
    return run(win ? 'npm.cmd' : 'npm', ['run', args[2]!], {
      ...opts,
      cwd: fromRoot('apps', 'web'),
      shell: win,
    });
  }
  return res;
}

export function git(args: string[], cwd = repoRoot) {
  return run('git', args, { cwd });
}

/** Parses a dotenv-style file into ordered [key, value] pairs (no expansion). */
export function parseDotenv(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    map.set(key, value);
  }
  return map;
}

/**
 * Secrets as listed (empty) in `.env.example` (spec 19 §4 + spec 20 §5/§14). gen-env fills every one of them.
 * `KAMAILIO_AUTH_SECRET_PREV` is deliberately NOT here: gen-env never generates it (spec 20 §14).
 */
export const SECRET_KEYS = [
  'POSTGRES_PASSWORD',
  'AZID_OWNER_PASSWORD',
  'AZID_APP_PASSWORD',
  'REDIS_API_PASSWORD',
  'REDIS_KAMAILIO_PASSWORD',
  'KAMAILIO_AUTH_SECRET',
  'CLICKHOUSE_PASSWORD',
  'GARAGE_RPC_SECRET',
  'GARAGE_DEFAULT_ACCESS_KEY',
  'GARAGE_DEFAULT_SECRET_KEY',
  'FS_ESL_PASSWORD',
  'TELNYX_SIP_PASSWORD',
  'TURN_AUTH_SECRET',
  'JWT_SECRET',
] as const;

/** Keys spec 20 §5 adds to `.env.example`. */
export const SPRINT2_ENV_KEYS = [
  'KAMAILIO_AUTH_SECRET',
  'REDIS_API_PASSWORD',
  'REDIS_KAMAILIO_PASSWORD',
  'KAMAILIO_AUTH_SECRET_PREV',
  'SIP_DOMAIN',
  'SIP_WSS_URL',
  'TURN_URLS',
  'SIP_CREDENTIAL_TTL_SECONDS',
  'REDIS_URL',
  'DEV_CREDENTIALS_ENABLED',
  'NEXT_PUBLIC_AZID_DEV_TOOLS',
] as const;

/** Every key in `.env.example` (spec 19 §4, minus `REDIS_PASSWORD`, plus spec 20 §5). */
export const SPEC_ENV_KEYS = [
  ...SPRINT2_ENV_KEYS,
  'COMPOSE_PROJECT_NAME',
  'COMPOSE_FILE',
  'COMPOSE_PATH_SEPARATOR',
  'POSTGRES_HOST_PORT',
  'POSTGRES_PASSWORD',
  'AZID_OWNER_PASSWORD',
  'AZID_APP_PASSWORD',
  'DATABASE_URL',
  'DATABASE_MIGRATE_URL',
  'TEST_DATABASE_URL',
  'TEST_DATABASE_MIGRATE_URL',
  'CLICKHOUSE_DB',
  'CLICKHOUSE_USER',
  'CLICKHOUSE_PASSWORD',
  'GARAGE_RPC_SECRET',
  'GARAGE_DEFAULT_ACCESS_KEY',
  'GARAGE_DEFAULT_SECRET_KEY',
  'GARAGE_DEFAULT_BUCKET',
  'FS_ESL_PASSWORD',
  'TURN_REALM',
  'TURN_AUTH_SECRET',
  'PORT',
  'NODE_ENV',
  'WEB_ORIGIN',
  'JWT_SECRET',
  'JWT_ISSUER',
  'JWT_AUDIENCE',
] as const;

export const EXPECTED_SERVICES = ['postgres', 'redis', 'clickhouse', 'garage', 'kamailio', 'rtpengine', 'coturn', 'freeswitch'] as const;

/** Spec §3 image references (tag part; digests are checked separately). */
export const EXPECTED_IMAGES: Record<(typeof EXPECTED_SERVICES)[number], string> = {
  postgres: 'postgres:18.7-trixie',
  redis: 'redis:8.10.3-alpine',
  clickhouse: 'clickhouse/clickhouse-server:26.3.69.4',
  garage: 'dxflrs/garage:v2.5.0',
  kamailio: 'ghcr.io/kamailio/kamailio:6.1.5-trixie',
  coturn: 'coturn/coturn:4.19.2-r0',
  rtpengine: 'azidtalk/rtpengine:mr13.5.1.32',
  freeswitch: 'azidtalk/freeswitch:1.11.4',
};
