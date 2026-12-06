// Stack health gate and service restoration for every stack-backed suite (smoke, api `stack`, and anything that
// stops or recreates a service). Dependency-light on purpose: no vitest import, so the globalSetups can use it.
//
// Robustness rule (spec 21 WP9): a test that stops, restarts or recreates redis, kamailio or freeswitch restores it
// in `finally` / `afterAll` with `docker compose up -d --wait <svc>` (restoreService). `docker compose start` is not
// enough: it cannot bring back a removed container and does not wait for health. The globalSetups also check, before
// the first test and after the last one, that all 8 long-running services are running and healthy, and bring up any
// that are not.
import { fromRoot, run, type ExecResult } from './repo.js';

/** The 8 long-running compose services (`garage-volumes` is a one-shot init job and exits by design). */
export const REQUIRED_SERVICES = ['postgres', 'redis', 'clickhouse', 'garage', 'freeswitch', 'kamailio', 'coturn', 'rtpengine'] as const;
export type RequiredService = (typeof REQUIRED_SERVICES)[number];

/** `dev` = compose.yaml + compose.dev.yaml (loopback publishes); `base` = compose.yaml only. */
export type ComposeMode = 'dev' | 'base';

const text = (r: ExecResult) => `${r.stdout}\n${r.stderr}`.trim();

function compose(args: string[], timeoutMs = 120_000): Promise<ExecResult> {
  return run('docker', ['compose', ...args], { cwd: fromRoot(), timeoutMs });
}

/**
 * Compose file arguments that keep a service in the mode the stack runs in. `dev` relies on COMPOSE_FILE from the
 * repo-root `.env` (compose.yaml:compose.dev.yaml); `base` pins compose.yaml so a restore never adds dev publishes.
 * `null` (nothing running, mode unknown) uses the project default, as `pnpm infra:up` does.
 */
export function composeFileArgs(mode: ComposeMode | null): string[] {
  return mode === 'base' && !process.env.COMPOSE_FILE ? ['-f', fromRoot('compose.yaml')] : [];
}

interface PsRow {
  Service: string;
  State: string;
  Health: string;
}

async function ps(): Promise<PsRow[]> {
  const r = await compose(['ps', '--all', '--format', 'json']);
  if (r.code !== 0) throw new Error(`docker compose ps failed: ${text(r)}`);
  const body = r.stdout.trim();
  if (!body) return [];
  if (body.startsWith('[')) return JSON.parse(body) as PsRow[];
  return body
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l) as PsRow);
}

/** Services from REQUIRED_SERVICES that are missing, not running, or not (yet) healthy. */
export async function unhealthyServices(): Promise<Array<{ service: RequiredService; state: string; health: string }>> {
  const rows = await ps();
  const bad: Array<{ service: RequiredService; state: string; health: string }> = [];
  for (const service of REQUIRED_SERVICES) {
    const row = rows.find((r) => r.Service === service);
    const state = row?.State ?? 'missing';
    const health = row?.Health ?? '';
    // Every required service has a compose healthcheck, so a running one must also report `healthy`.
    if (state !== 'running' || health !== 'healthy') bad.push({ service, state, health });
  }
  return bad;
}

/**
 * The mode of the running stack, tolerant of stopped services (unlike helpers/stack.ts `stackMode`, which throws when a
 * service has no container). Anything published on the host -> `dev`. Nothing running at all -> `null`.
 */
export async function detectComposeMode(): Promise<ComposeMode | null> {
  let anyRunning = false;
  for (const service of REQUIRED_SERVICES) {
    const id = (await compose(['ps', '-q', service])).stdout.trim();
    if (!id) continue;
    anyRunning = true;
    const r = await run('docker', ['inspect', '-f', '{{json .NetworkSettings.Ports}}', id]);
    if (r.code !== 0) continue;
    const ports = JSON.parse(r.stdout.trim() || 'null') as Record<string, unknown[] | null> | null;
    if (Object.values(ports ?? {}).some((b) => Array.isArray(b) && b.length > 0)) return 'dev';
  }
  return anyRunning ? 'base' : null;
}

/**
 * `docker compose up -d --wait <service>` in the given mode. Use in `finally` / `afterAll` of every test that stops,
 * restarts or recreates a service. Compute `mode` BEFORE stopping anything (detectComposeMode needs running services).
 */
export async function restoreService(service: string, mode: ComposeMode | null): Promise<void> {
  const r = await compose([...composeFileArgs(mode), 'up', '-d', '--wait', '--wait-timeout', '300', service], 420_000);
  if (r.code !== 0) throw new Error(`docker compose up -d --wait ${service} failed (exit ${r.code}): ${text(r)}`);
}

/**
 * Brings every unhealthy REQUIRED_SERVICE up with `docker compose up -d --wait`, then re-checks all 8. Throws (with the
 * per-service state) if any is still not healthy. Returns the services it had to restore.
 */
export async function ensureRequiredServicesHealthy(log: (msg: string) => void = () => undefined): Promise<string[]> {
  const before = await unhealthyServices();
  if (before.length === 0) return [];
  const names = before.map((b) => b.service);
  log(`not healthy at start: ${before.map((b) => `${b.service}(${b.state}${b.health ? `/${b.health}` : ''})`).join(', ')}; bringing up`);
  const mode = await detectComposeMode();
  const r = await compose([...composeFileArgs(mode), 'up', '-d', '--wait', '--wait-timeout', '600', ...names], 900_000);
  if (r.code !== 0) throw new Error(`docker compose up -d --wait ${names.join(' ')} failed (exit ${r.code}): ${text(r)}`);
  const after = await unhealthyServices();
  if (after.length > 0) {
    throw new Error(`services still not healthy after up --wait: ${after.map((a) => `${a.service}(${a.state}/${a.health})`).join(', ')}`);
  }
  log(`restored: ${names.join(', ')}`);
  return names;
}

/** True when the Docker engine answers (the gate is skipped without Docker; the suites skip or fail on their own). */
export async function dockerEngineUp(): Promise<boolean> {
  const r = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 20_000 });
  return r.code === 0 && r.stdout.trim() !== '';
}
