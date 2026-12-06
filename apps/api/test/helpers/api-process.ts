// Black-box helpers: build once, spawn `node dist/main.js`, and a TCP proxy that can "take Postgres down".
// Test infrastructure only.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { apiRoot } from './env.js';

const DIST_MAIN = path.join(apiRoot, 'dist', 'main.js');

function newestMtime(dir: string): number {
  let newest = 0;
  if (!existsSync(dir)) return newest;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? newestMtime(full) : statSync(full).mtimeMs);
  }
  return newest;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Builds apps/api (`pnpm run build`) when dist/main.js is missing or older than src/. Serialised across workers. */
export async function ensureApiBuilt(): Promise<void> {
  const fresh = () => existsSync(DIST_MAIN) && statSync(DIST_MAIN).mtimeMs >= newestMtime(path.join(apiRoot, 'src'));
  if (fresh()) return;
  const lock = path.join(os.tmpdir(), 'azidtalk-api-build.lock');
  const deadline = Date.now() + 300_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 300_000) rmSync(lock, { recursive: true, force: true });
      if (Date.now() > deadline) throw new Error('timed out waiting for another worker to build apps/api');
      await pause(500);
    }
  }
  try {
    if (fresh()) return;
    const win = process.platform === 'win32';
    await new Promise<void>((resolve, reject) => {
      execFile(
        win ? 'pnpm.cmd' : 'pnpm',
        ['run', 'build'],
        { cwd: apiRoot, shell: win, timeout: 300_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => (err ? reject(new Error(`apps/api build failed:\n${stdout}\n${stderr}`)) : resolve()),
      );
    });
    if (!existsSync(DIST_MAIN)) throw new Error(`build succeeded but ${DIST_MAIN} does not exist`);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** Minimal environment for the child: OS essentials + exactly the given vars (no inherited .env values). */
function childEnv(vars: Record<string, string>): NodeJS.ProcessEnv {
  const keep = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, ...vars };
}

export interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  elapsedMs: number;
  output: string;
  timedOut: boolean;
}

/** Runs dist/main.js and waits for it to exit (killing it after `timeoutMs`). */
export function runApiToExit(vars: Record<string, string>, timeoutMs: number): Promise<ExitResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    let output = '';
    let timedOut = false;
    const child = spawn(process.execPath, [DIST_MAIN], { cwd: apiRoot, env: childEnv(vars), windowsHide: true });
    child.stdout.on('data', (d) => (output += String(d)));
    child.stderr.on('data', (d) => (output += String(d)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, elapsedMs: Date.now() - start, output, timedOut });
    });
  });
}

export interface RunningApi {
  child: ChildProcess;
  base: string;
  port: number;
  output: () => string;
  stop: () => Promise<void>;
}

export interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Raw HTTP (lets tests set Origin and other headers fetch() might restrict). */
export function httpRequest(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; timeoutMs?: number; body?: string } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: opts.method ?? 'GET', headers: opts.headers, timeout: opts.timeoutMs ?? 10_000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('timeout', () => req.destroy(new Error(`timeout: ${url}`)));
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** POST with a raw body (JSON content type unless overridden). */
export function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<HttpResult> {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return httpRequest(url, { method: 'POST', body: text, headers: { 'content-type': 'application/json', ...headers } });
}

/** Spawns dist/main.js on a free port and resolves once it answers HTTP (any status). */
export async function startApi(vars: Record<string, string>, readyTimeoutMs = 30_000): Promise<RunningApi> {
  const port = await freePort();
  let output = '';
  const child = spawn(process.execPath, [DIST_MAIN], {
    cwd: apiRoot,
    env: childEnv({ ...vars, PORT: String(port) }),
    windowsHide: true,
  });
  child.stdout?.on('data', (d) => (output += String(d)));
  child.stderr?.on('data', (d) => (output += String(d)));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + readyTimeoutMs;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`API exited (${child.exitCode}) before listening:\n${output}`);
    try {
      await httpRequest(`${base}/health`, { timeoutMs: 2000 });
      break;
    } catch {
      if (Date.now() > deadline) {
        child.kill('SIGKILL');
        throw new Error(`API did not listen within ${readyTimeoutMs} ms:\n${output}`);
      }
      await pause(200);
    }
  }
  return {
    child,
    base,
    port,
    output: () => output,
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      }),
  };
}

/** TCP proxy in front of Postgres. `down()` drops every connection and refuses new ones; `up()` restores. */
export class PgProxy {
  private server: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  port = 0;

  constructor(
    private readonly targetHost: string,
    private readonly targetPort: number,
  ) {}

  async up(): Promise<void> {
    if (this.server) return;
    const server = net.createServer((client) => {
      const upstream = net.connect({ host: this.targetHost, port: this.targetPort });
      this.sockets.add(client);
      this.sockets.add(upstream);
      const drop = () => {
        client.destroy();
        upstream.destroy();
        this.sockets.delete(client);
        this.sockets.delete(upstream);
      };
      client.on('error', drop).on('close', drop);
      upstream.on('error', drop).on('close', drop);
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', () => resolve());
    });
    this.port = (server.address() as net.AddressInfo).port;
    this.server = server;
  }

  async down(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Rewrites a postgres URL to go through this proxy. */
  wrap(url: string): string {
    const u = new URL(url);
    u.hostname = '127.0.0.1';
    u.port = String(this.port);
    return u.toString();
  }
}
