// Sprint 2 smoke helpers (spec 20 §10.3): in-network probe containers, stack-mode detection, kamcmd/fs_cli,
// ephemeral credentials and state restoration (bans, Redis). Test infrastructure only.
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { containerId, exec, execSh, publishedPorts, rootEnv } from './docker.js';
import { GATEWAY_IPS, PROBE_LABEL, PROBE_NAME_PREFIX, SERVICE_IPS, type ProbeNetwork } from './probe-ips.js';
import { fromRoot, run, type ExecResult } from './repo.js';

/** Pinned probe image (spec 20 §3: no new images; SIP probes use the pinned node image). */
export const PROBE_IMAGE = 'node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc';

// Aliases of the central registry (helpers/probe-ips.ts); IPs are declared only there.
export const KAMAILIO_EDGE_IP = SERVICE_IPS.kamailioEdge;
export const KAMAILIO_VOICE_IP = SERVICE_IPS.kamailioVoice;
export const FS_VOICE_IP = SERVICE_IPS.freeswitchVoice;
export const RTPENGINE_EDGE_IP = SERVICE_IPS.rtpengineEdge;
export const COTURN_EDGE_IP = SERVICE_IPS.coturnEdge;
export const EDGE_GATEWAY_IP = GATEWAY_IPS.edge;
export const SIP_DOMAIN = 'azidtalk.local';
export const WSS_PORT = 7443;

export const out = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;

export function projectName(): string {
  try {
    return rootEnv().get('COMPOSE_PROJECT_NAME') || 'azidtalk';
  } catch {
    return 'azidtalk';
  }
}

export function webOrigin(): string {
  return rootEnv().get('WEB_ORIGIN') ?? 'http://localhost:3000';
}

// ---------------------------------------------------------------------------------------------------------------
// Probe containers
// ---------------------------------------------------------------------------------------------------------------

/** `{ network, ip }` must be a PROBE_IPS slot from helpers/probe-ips.ts (asserted by tests/repo). */
export type ProbeNet = { network: ProbeNetwork; ip: string } | { container: string };

/**
 * Runs `tests/helpers/sip-probe.mjs` in a throwaway pinned node container.
 * - `{ network, ip }`: attached to `<project>_<network>` with that fixed IP (a PROBE_IPS slot).
 * - `{ container }`: shares that compose service's network namespace (its source IP).
 * The request travels in the PROBE_JSON env var (passed by name, so it is never on any argv). The container is
 * force-removed in `finally`, and labelled PROBE_LABEL so the next run's stack lock can reap it if this run is
 * killed before `finally` runs.
 */
export async function probe<T = Record<string, unknown>>(
  where: ProbeNet,
  request: Record<string, unknown>,
  timeoutMs = 120_000,
): Promise<T> {
  const name = `${PROBE_NAME_PREFIX}${randomBytes(4).toString('hex')}`;
  const netArgs =
    'container' in where
      ? ['--network', `container:${await containerId(where.container)}`]
      : ['--network', `${projectName()}_${where.network}`, '--ip', where.ip];
  const env = { ...process.env, PROBE_JSON: JSON.stringify(request) };
  let res: ExecResult;
  try {
    res = await run(
      'docker',
      [
        'run',
        '--rm',
        '--name',
        name,
        '--label',
        `${PROBE_LABEL}=1`,
        ...netArgs,
        '--security-opt',
        'no-new-privileges:true',
        '--cap-drop',
        'ALL',
        '-v',
        `${fromRoot('tests', 'helpers')}:/probe:ro`,
        '-e',
        'PROBE_JSON',
        PROBE_IMAGE,
        'node',
        '/probe/sip-probe.mjs',
      ],
      { env, timeoutMs },
    );
  } finally {
    await run('docker', ['rm', '-f', name], { timeoutMs: 30_000 });
  }
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith('PROBE_RESULT '));
  if (!line) throw new Error(`probe produced no result (exit ${res.code}):\n${out(res)}`);
  const parsed = JSON.parse(line.slice('PROBE_RESULT '.length)) as T & { probeError?: string };
  if (parsed.probeError) throw new Error(`probe failed: ${parsed.probeError}`);
  return parsed;
}

/** Imports the same probe module on the host (for the dev-only 127.0.0.1 publishes). */
export async function hostProbe<T = Record<string, unknown>>(request: Record<string, unknown>): Promise<T> {
  const mod = (await import('./sip-probe.mjs')) as { runProbe: (r: Record<string, unknown>) => Promise<T> };
  return mod.runProbe(request);
}

// ---------------------------------------------------------------------------------------------------------------
// Stack mode (same rule as the Sprint 1 isolation test: anything published -> dev overlay loaded)
// ---------------------------------------------------------------------------------------------------------------

export type StackMode = 'dev' | 'base';

export async function stackMode(): Promise<StackMode> {
  for (const svc of ['postgres', 'redis', 'clickhouse', 'garage', 'freeswitch', 'kamailio', 'coturn']) {
    if (Object.keys(await publishedPorts(svc)).length > 0) return 'dev';
  }
  return 'base';
}

/** Preprocessor defines of the running Kamailio (`kamcmd core.ppdefines`). */
export async function kamailioDefines(): Promise<string> {
  const r = await kamcmd(['core.ppdefines']);
  return out(r);
}

// ---------------------------------------------------------------------------------------------------------------
// Kamailio / FreeSWITCH / Redis
// ---------------------------------------------------------------------------------------------------------------

export function kamcmd(args: string[]): Promise<ExecResult> {
  return exec('kamailio', ['kamcmd', ...args], 30_000);
}

/** Clears the ban, auth-failure, and WS-handshake htables (restores state after a ban/rate test). */
export async function flushBans(): Promise<void> {
  for (const table of ['ipban', 'authfail', 'wsconn']) await kamcmd(['htable.flush', table]);
}

/** redis-cli as `default` (Kamailio's read-only ACL user) inside the redis container. */
export function redisKamailio(args: string[]): Promise<ExecResult> {
  return execSh(
    'redis',
    `REDISCLI_AUTH="$REDIS_KAMAILIO_PASSWORD" redis-cli -e --no-auth-warning --user default -h 127.0.0.1 ${args.map(shq).join(' ')}`,
  );
}

/**
 * Interactive probe: spawns `sip-probe.mjs`, waits for `PROBE_READY` on stdout, invokes `onReady()`, then sends
 * `GO\n` on stdin and collects `PROBE_RESULT`.
 */
export async function probeInteractive<T = Record<string, unknown>>(
  where: ProbeNet,
  request: Record<string, unknown>,
  onReady: () => Promise<void>,
  timeoutMs = 120_000,
): Promise<T> {
  const name = `${PROBE_NAME_PREFIX}${randomBytes(4).toString('hex')}`;
  const netArgs =
    'container' in where
      ? ['--network', `container:${await containerId(where.container)}`]
      : ['--network', `${projectName()}_${where.network}`, '--ip', where.ip];
  const env = { ...process.env, PROBE_JSON: JSON.stringify(request) };
  try {
    return await new Promise<T>((resolve, reject) => {
      const child = spawn(
        'docker',
        [
          'run',
          '-i',
          '--rm',
          '--name',
          name,
          '--label',
          `${PROBE_LABEL}=1`,
          ...netArgs,
          '--security-opt',
          'no-new-privileges:true',
          '--cap-drop',
          'ALL',
          '-v',
          `${fromRoot('tests', 'helpers')}:/probe:ro`,
          '-e',
          'PROBE_JSON',
          PROBE_IMAGE,
          'node',
          '/probe/sip-probe.mjs',
        ],
        { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
      let stdout = '';
      let stderr = '';
      let readyHandled = false;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`interactive probe timed out after ${timeoutMs} ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, timeoutMs);
      child.stderr.on('data', (d) => (stderr += String(d)));
      child.stdout.on('data', (d) => {
        stdout += String(d);
        if (!readyHandled && stdout.includes('PROBE_READY')) {
          readyHandled = true;
          Promise.resolve()
            .then(onReady)
            .then(
              () => child.stdin.end('GO\n'),
              (err) => {
                clearTimeout(timer);
                child.kill('SIGKILL');
                reject(err);
              },
            );
        }
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        const line = stdout.split(/\r?\n/).find((l) => l.startsWith('PROBE_RESULT '));
        if (!line) return reject(new Error(`interactive probe exited ${code} without result:\n${stdout}\n${stderr}`));
        const parsed = JSON.parse(line.slice('PROBE_RESULT '.length)) as T & { probeError?: string };
        if (parsed.probeError) return reject(new Error(`probe failed: ${parsed.probeError}`));
        resolve(parsed);
      });
    });
  } finally {
    await run('docker', ['rm', '-f', name], { timeoutMs: 30_000 });
  }
}

/** fs_cli API call authenticated with the container's own password (works before and after WP2's fs_cli conf). */
export async function fsApi(command: string): Promise<string> {
  const res = await execSh('freeswitch', `fs_cli -p "$FS_ESL_PASSWORD" -x "${command}"`);
  if (res.code !== 0) throw new Error(`fs_cli -x "${command}" failed (${res.code}): ${out(res)}`);
  return res.stdout;
}

export async function fsChannelCount(): Promise<number> {
  const text = await fsApi('show channels count');
  const m = /(\d+)\s+total/.exec(text);
  if (!m) throw new Error(`unexpected "show channels count" output: ${text}`);
  return Number(m[1]);
}

/** Waits until FreeSWITCH has no channels (teardown of an earlier call); throws with the last count. */
export async function waitNoFsChannels(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let n = -1;
  for (;;) {
    n = await fsChannelCount();
    if (n === 0) return;
    if (Date.now() > deadline) throw new Error(`FreeSWITCH still has ${n} channel(s) after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** redis-cli as `azid_api` inside the redis container (password via REDISCLI_AUTH env, never argv). */
export function redisApi(args: string[]): Promise<ExecResult> {
  return execSh(
    'redis',
    `REDISCLI_AUTH="$REDIS_API_PASSWORD" redis-cli --no-auth-warning --user azid_api -h 127.0.0.1 ${args.map(shq).join(' ')}`,
  );
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Waits until a compose service reports healthy. */
export async function waitHealthy(service: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const id = await containerId(service).catch(() => '');
    if (id) {
      const r = await run('docker', ['inspect', '-f', '{{.State.Health.Status}}', id]);
      if (r.stdout.trim() === 'healthy') return;
    }
    if (Date.now() > deadline) throw new Error(`${service} not healthy within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// Restoring a stopped/recreated service: use `restoreService` from ./stack-health.ts (`docker compose up -d --wait`),
// never `docker compose start` (it cannot bring back a removed container). Enforced by tests/repo/sprint3.test.ts.

// ---------------------------------------------------------------------------------------------------------------
// Ephemeral credentials (spec 20 D7): username `<expiry>:<sipUser>`, password base64(HMAC-SHA1(secret, username)).
// Computed here independently of the API so the smoke tests don't depend on WP5.
// ---------------------------------------------------------------------------------------------------------------

export interface Cred {
  user: string;
  authUser: string;
  password: string;
}

export function hmacB64(secret: string, data: string): string {
  return createHmac('sha1', secret).update(data).digest('base64');
}

export function ephemeral(sipUser: string, secret: string, ttlSeconds = 600, nowMs = Date.now()): Cred {
  const authUser = `${Math.floor(nowMs / 1000) + ttlSeconds}:${sipUser}`;
  return { user: sipUser, authUser, password: hmacB64(secret, authUser) };
}

export function kamailioSecret(): string {
  const v = rootEnv().get('KAMAILIO_AUTH_SECRET');
  if (!v) throw new Error('KAMAILIO_AUTH_SECRET missing from the repo-root .env (run `pnpm env:init --add-missing`)');
  return v;
}

export function turnSecret(): string {
  const v = rootEnv().get('TURN_AUTH_SECRET');
  if (!v) throw new Error('TURN_AUTH_SECRET missing from the repo-root .env');
  return v;
}

/** A unique sip user in a fixture tenant, so tests never share registrations or revocation keys. */
export function uniqueSipUser(tenant: 'devtest' | 'devother' = 'devtest'): string {
  return `${tenant}-${String(100000 + Math.floor(Math.random() * 899999))}`;
}

/** Common WSS target from inside the edge network. */
export function wssTarget(): { host: string; port: number; origin: string; domain: string; servername: string } {
  return { host: KAMAILIO_EDGE_IP, port: WSS_PORT, origin: webOrigin(), domain: SIP_DOMAIN, servername: 'localhost' };
}
