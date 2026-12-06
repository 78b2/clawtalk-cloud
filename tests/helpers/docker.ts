import { createHash, createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { describe, it } from 'vitest';
import { fromRoot, parseDotenv, readRepoFile, run, type ExecResult } from './repo.js';

/** True when the Docker engine (not just the CLI) answers. */
export async function dockerReachable(): Promise<{ ok: boolean; detail: string }> {
  const res = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 20_000 });
  const ok = res.code === 0 && res.stdout.trim() !== '';
  return { ok, detail: ok ? `engine ${res.stdout.trim()}` : (res.stderr.trim() || 'docker info failed').split(/\r?\n/)[0]! };
}

/**
 * `describe` for Docker-backed smoke suites.
 * - engine reachable -> runs
 * - unreachable, local -> skipped with a clear message
 * - unreachable, CI    -> fails (a smoke job without Docker is a broken job, not a pass)
 */
export async function describeWithDocker(name: string, fn: () => void): Promise<void> {
  const { ok, detail } = await dockerReachable();
  if (ok) {
    describe(name, fn);
    return;
  }
  const msg = `Docker engine not reachable (${detail}).`;
  if (process.env.CI) {
    describe(name, () => {
      it('requires a reachable Docker engine in CI', () => {
        throw new Error(`${msg} Smoke tests must not be skipped in CI.`);
      });
    });
    return;
  }
  console.warn(`[smoke] SKIP "${name}" — ${msg} Start Docker Desktop and run \`pnpm infra:up\` to run it.`);
  describe.skip(name, fn);
}

export function compose(args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<ExecResult> {
  return run('docker', ['compose', ...args], { cwd: fromRoot(), env: opts.env, timeoutMs: opts.timeoutMs ?? 120_000 });
}

/** `docker compose exec -T <service> <cmd...>` */
export function exec(service: string, cmd: string[], timeoutMs = 60_000): Promise<ExecResult> {
  return compose(['exec', '-T', service, ...cmd], { timeoutMs });
}

/** Runs `sh -c <script>` inside the container (container-side shell, never a host shell). */
export function execSh(service: string, script: string, timeoutMs = 60_000): Promise<ExecResult> {
  return exec(service, ['sh', '-c', script], timeoutMs);
}

let upPromise: Promise<ExecResult> | undefined;
/** Brings the stack up once per test file (`up -d --wait`); later calls reuse the result. */
export function ensureStackUp(): Promise<ExecResult> {
  upPromise ??= compose(['up', '-d', '--wait', '--wait-timeout', '600'], { timeoutMs: 900_000 });
  return upPromise;
}

export interface PsEntry {
  Service: string;
  State: string;
  Health: string;
}

export async function composePs(): Promise<PsEntry[]> {
  const res = await compose(['ps', '--all', '--format', 'json']);
  if (res.code !== 0) throw new Error(`docker compose ps failed: ${res.stderr}`);
  const text = res.stdout.trim();
  if (!text) return [];
  if (text.startsWith('[')) return JSON.parse(text) as PsEntry[];
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l) as PsEntry);
}

export async function containerId(service: string): Promise<string> {
  const id = (await compose(['ps', '-q', service])).stdout.trim();
  if (!id) throw new Error(`${service} container not found`);
  return id;
}

/** Host-published bindings of a running service, e.g. `{ '5432/tcp': ['127.0.0.1:5432'] }` (empty when none). */
export async function publishedPorts(service: string): Promise<Record<string, string[]>> {
  const res = await run('docker', ['inspect', '-f', '{{json .NetworkSettings.Ports}}', await containerId(service)]);
  if (res.code !== 0) throw new Error(`docker inspect ${service} failed: ${res.stderr}`);
  const raw = JSON.parse(res.stdout.trim() || 'null') as Record<string, Array<{ HostIp: string; HostPort: string }> | null> | null;
  const out: Record<string, string[]> = {};
  for (const [port, bindings] of Object.entries(raw ?? {})) {
    if (bindings && bindings.length > 0) out[port] = bindings.map((b) => `${b.HostIp}:${b.HostPort}`);
  }
  return out;
}

/** `{ data: '10.0.30.5', voice: '10.0.10.40' }` — keyed by compose network name (project prefix stripped). */
export async function containerIpsByNetwork(service: string): Promise<Record<string, string>> {
  const res = await run('docker', [
    'inspect',
    '-f',
    '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}} {{end}}',
    await containerId(service),
  ]);
  const out: Record<string, string> = {};
  for (const pair of res.stdout.trim().split(/\s+/).filter(Boolean)) {
    const [net, ip] = pair.split('=');
    if (net && ip) out[net.replace(/^.*?_(?=[^_]+$)/, '')] = ip;
  }
  return out;
}

/** TCP connect attempt from inside `service` (bash /dev/tcp, container-side). True if it connected. */
export async function canConnect(service: string, host: string, port: number): Promise<boolean> {
  const res = await exec(service, ['timeout', '3', 'bash', '-c', 'exec 3<>/dev/tcp/$0/$1', host, String(port)], 20_000);
  return res.code === 0;
}

/**
 * Container-side ESL probe. Prints `ESL_PROBE:` markers: CONNECT_FAILED | BANNER (headers) | REPLY (auth reply
 * headers) | REST (remaining body) then EOF (server closed) or OPEN (still open after 2 s).
 * Password arg `-` means "use the container's own $FS_ESL_PASSWORD" (never on a command line); '' means don't auth.
 */
const ESL_PROBE = [
  'exec 3<>"/dev/tcp/$1/$2" || { echo "ESL_PROBE:CONNECT_FAILED"; exit 0; }',
  'pw="$3"; [ "$pw" = "-" ] && pw="$FS_ESL_PASSWORD"',
  'headers=""',
  'while IFS= read -r -t 3 line <&3; do line="${line%$\'\\r\'}"; [ -z "$line" ] && break; headers="$headers$line"$\'\\n\'; done',
  'printf "ESL_PROBE:BANNER\\n%s" "$headers"',
  'case "$headers" in *auth/request*) if [ -n "$pw" ]; then printf "auth %s\\n\\n" "$pw" >&3; echo "ESL_PROBE:REPLY";',
  '  while IFS= read -r -t 3 line <&3; do line="${line%$\'\\r\'}"; [ -z "$line" ] && break; printf "%s\\n" "$line"; done; fi ;; esac',
  'echo "ESL_PROBE:REST"',
  'while :; do IFS= read -r -t 2 line <&3; rc=$?; [ -n "$line" ] && printf "%s\\n" "$line";',
  '  if [ $rc -ne 0 ]; then if [ $rc -gt 128 ]; then echo "ESL_PROBE:OPEN"; else echo "ESL_PROBE:EOF"; fi; break; fi; done',
].join('\n');

export interface EslProbe {
  connected: boolean;
  banner: string;
  reply: string;
  rest: string;
  closed: boolean;
  raw: string;
}

export async function eslProbe(service: string, host: string, port = 8021, password = ''): Promise<EslProbe> {
  const res = await exec(service, ['timeout', '15', 'bash', '-c', ESL_PROBE, 'esl-probe', host, String(port), password], 30_000);
  const raw = `${res.stdout}\n${res.stderr}`;
  const section = (name: string) => {
    const m = new RegExp(`ESL_PROBE:${name}\\n([\\s\\S]*?)(?=ESL_PROBE:|$)`).exec(res.stdout);
    return (m?.[1] ?? '').trim();
  };
  return {
    connected: !res.stdout.includes('ESL_PROBE:CONNECT_FAILED') && res.stdout.includes('ESL_PROBE:BANNER'),
    banner: section('BANNER'),
    reply: section('REPLY'),
    rest: section('REST'),
    closed: res.stdout.includes('ESL_PROBE:EOF'),
    raw,
  };
}

/** True when the probe shows ESL refused the client: no TCP connection, or a rude-rejection / close without auth/request. */
export function eslDenied(p: EslProbe): boolean {
  if (!p.connected) return true;
  if (/auth\/request/.test(p.banner)) return false;
  return /rude-rejection|Access Denied/i.test(`${p.banner}\n${p.rest}`) || p.closed;
}

/** Raw HTTP/1.0 request sent from inside `service` with bash /dev/tcp. Returns the full response text. */
export async function httpFromContainer(service: string, host: string, port: number, request: string): Promise<string> {
  const script = 'exec 3<>"/dev/tcp/$1/$2" || exit 7; printf "%s" "$3" >&3; timeout 5 cat <&3';
  const res = await exec(service, ['timeout', '15', 'bash', '-c', script, 'http', host, String(port), request], 30_000);
  return res.stdout;
}

/** Values from the repo-root `.env` (generated by `pnpm env:init`). */
export function rootEnv(): Map<string, string> {
  if (!existsSync(fromRoot('.env'))) throw new Error('repo-root .env missing — run `pnpm env:init` first');
  return parseDotenv(readRepoFile('.env'));
}

/** Minimal AWS SigV4 signer for a bodiless S3 GET (used against Garage). */
export function signS3Get(opts: { url: URL; accessKey: string; secretKey: string; region: string; now?: Date }): Record<string, string> {
  const now = opts.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = createHash('sha256').update('').digest('hex');
  const host = opts.url.host;
  const canonicalQuery = [...opts.url.searchParams.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    'GET',
    opts.url.pathname || '/',
    canonicalQuery,
    `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${day}/${opts.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${opts.secretKey}`, day), opts.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    host,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
