// Cross-process lock for the stack-mutating suites (vitest `smoke` project, Playwright E2E). They share fixed probe
// IPs and stop/recreate compose services (kamailio, redis), so two overlapping runs (two agents, CI + local) break
// each other. Whoever holds the lock owns the shared dev stack; everyone else waits.
//
//   - Lock file: AZID_STACK_LOCK_PATH, default `<os.tmpdir()>/azidtalk-stack.lock`, created atomically with
//     `openSync(path, 'wx')` and holding JSON `{ pid, token, label, host, startedAt }`.
//   - Waiters poll, log "waiting for another stack test run, pid N" (first time, then once a minute) and give up
//     after AZID_STACK_LOCK_TIMEOUT_MS (default 30 min).
//   - A lock whose pid is no longer alive (killed run) is stale and is removed; so is an unreadable/empty file
//     older than `staleEmptyMs` (a crash between create and write). Removal happens under a short `.reap` guard so
//     two waiters never delete each other's fresh lock.
//   - Release only deletes the file if it still carries our token. Exit/signal handlers release on normal exit,
//     failure, Ctrl+C and SIGTERM; a hard kill leaves a stale lock that the next run reclaims.
//   - Re-entrancy: a child started by a lock holder may set AZID_STACK_LOCK_TOKEN to the holder's token; acquiring
//     then returns a no-op handle (used by the E2E wrapper, which must hold the lock before Playwright's webServers).
//
// Dependency-free on purpose: loaded by vitest, by Playwright and directly by Node (type stripping) from the
// E2E wrapper. Keep to erasable TypeScript syntax and node: builtins only.
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LOCK_FILE_NAME = 'azidtalk-stack.lock';
export const DEFAULT_TIMEOUT_MS = 30 * 60_000;
export const TOKEN_ENV = 'AZID_STACK_LOCK_TOKEN';

export interface LockInfo {
  pid: number;
  token: string;
  label: string;
  host: string;
  startedAt: string;
}

export interface StackLockOptions {
  /** Lock file path (default AZID_STACK_LOCK_PATH or `<tmpdir>/azidtalk-stack.lock`). */
  path?: string;
  /** Give up after this long (default AZID_STACK_LOCK_TIMEOUT_MS or 30 min). */
  timeoutMs?: number;
  pollMs?: number;
  /** How often the "waiting" line repeats while blocked. */
  logEveryMs?: number;
  /** An unparsable/empty lock file older than this is stale. */
  staleEmptyMs?: number;
  /** Who holds the lock, e.g. `smoke` or `e2e`; shown to waiters. */
  label?: string;
  log?: (msg: string) => void;
  /** Release on process exit / SIGINT / SIGTERM / SIGHUP / SIGBREAK (default true). */
  exitHandlers?: boolean;
  /** Token inherited from a parent holder (default process.env.AZID_STACK_LOCK_TOKEN). */
  inheritedToken?: string;
}

export interface StackLockHandle {
  readonly path: string;
  readonly token: string;
  readonly pid: number;
  /** True when the lock was already held by a parent run (release is a no-op). */
  readonly reentrant: boolean;
  /** Time spent waiting for another holder. */
  readonly waitedMs: number;
  /** Pids of stale holders removed while acquiring. */
  readonly reclaimedStale: number[];
  release(): void;
}

export function defaultLockPath(): string {
  return process.env.AZID_STACK_LOCK_PATH || path.join(os.tmpdir(), LOCK_FILE_NAME);
}

function defaultTimeoutMs(): number {
  const v = Number(process.env.AZID_STACK_LOCK_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TIMEOUT_MS;
}

const defaultLog = (msg: string): void => {
  process.stderr.write(`[stack-lock] ${msg}\n`);
};

/** True when a process with this pid exists (EPERM = exists but not ours). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type Snapshot =
  { kind: 'gone' } | { kind: 'held'; raw: string; info: LockInfo; mtimeMs: number } | { kind: 'garbage'; raw: string; mtimeMs: number };

function snapshot(file: string): Snapshot {
  let raw: string;
  let mtimeMs: number;
  try {
    raw = readFileSync(file, 'utf8');
    mtimeMs = statSync(file).mtimeMs;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'gone' };
    throw e;
  }
  try {
    const v = JSON.parse(raw) as Partial<LockInfo>;
    if (v && typeof v.pid === 'number' && typeof v.token === 'string') {
      return {
        kind: 'held',
        raw,
        mtimeMs,
        info: {
          pid: v.pid,
          token: v.token,
          label: String(v.label ?? '?'),
          host: String(v.host ?? '?'),
          startedAt: String(v.startedAt ?? '?'),
        },
      };
    }
  } catch {
    // fall through: partially written or foreign content
  }
  return { kind: 'garbage', raw, mtimeMs };
}

/** Current holder, or undefined when the lock is free or unreadable. */
export function readLock(file: string = defaultLockPath()): LockInfo | undefined {
  const s = snapshot(file);
  return s.kind === 'held' ? s.info : undefined;
}

function isStale(s: Snapshot, staleEmptyMs: number): boolean {
  if (s.kind === 'held') return !isPidAlive(s.info.pid);
  if (s.kind === 'garbage') return Date.now() - s.mtimeMs > staleEmptyMs;
  return false;
}

function unlinkQuiet(file: string): void {
  try {
    unlinkSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/**
 * Removes the lock if it still is exactly the stale content we saw. Serialized by a `.reap` guard file so two
 * waiters cannot both decide "stale" and then delete the lock the faster one just created. Returns true if the
 * stale lock is gone (removed by us or by someone else).
 */
function reapStale(file: string, seen: Snapshot, staleEmptyMs: number): boolean {
  const guard = `${file}.reap`;
  let fd: number;
  try {
    fd = openSync(guard, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    // Another waiter is reaping. A guard older than 30 s belongs to a process that died inside the guard.
    try {
      if (Date.now() - statSync(guard).mtimeMs > 30_000) unlinkQuiet(guard);
    } catch {
      // guard vanished meanwhile
    }
    return false;
  }
  try {
    closeSync(fd);
    const now = snapshot(file);
    if (now.kind === 'gone') return true;
    if (seen.kind === 'gone' || now.raw !== seen.raw || !isStale(now, staleEmptyMs)) return false;
    unlinkQuiet(file);
    return true;
  } finally {
    unlinkQuiet(guard);
  }
}

function tryCreate(file: string, info: LockInfo): boolean {
  let fd: number;
  try {
    fd = openSync(file, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
  try {
    writeSync(fd, JSON.stringify(info));
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Deletes the lock file only if it carries `token`. Safe to call repeatedly. Returns true if it deleted it. */
export function releaseLockFile(file: string, token: string): boolean {
  const s = snapshot(file);
  if (s.kind !== 'held' || s.info.token !== token) return false;
  unlinkQuiet(file);
  return true;
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;

function installExitHandlers(release: () => void): () => void {
  const onExit = (): void => release();
  const onSignal = (sig: NodeJS.Signals): void => {
    release();
    uninstall();
    // Nobody else handles it: behave like the default action (exit 128 + signal number).
    if (process.listenerCount(sig) === 0) process.exit(128 + (os.constants.signals[sig] ?? 1));
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const installed: Array<[string, (...a: any[]) => void]> = [['exit', onExit]];
  process.on('exit', onExit);
  for (const sig of SIGNALS) {
    if (sig === 'SIGBREAK' && process.platform !== 'win32') continue;
    process.on(sig, onSignal);
    installed.push([sig, onSignal]);
  }
  const uninstall = (): void => {
    for (const [ev, fn] of installed) process.removeListener(ev, fn);
  };
  return uninstall;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function describeHolder(s: Snapshot): string {
  if (s.kind === 'held') return `pid ${s.info.pid} (${s.info.label} on ${s.info.host}, since ${s.info.startedAt})`;
  if (s.kind === 'garbage') return `unknown holder (unreadable lock file)`;
  return 'nobody';
}

export async function acquireStackLock(opts: StackLockOptions = {}): Promise<StackLockHandle> {
  const file = opts.path ?? defaultLockPath();
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs();
  const pollMs = opts.pollMs ?? 1000;
  const logEveryMs = opts.logEveryMs ?? 60_000;
  const staleEmptyMs = opts.staleEmptyMs ?? 10_000;
  const log = opts.log ?? defaultLog;
  const label = opts.label ?? 'stack tests';
  const inherited = opts.inheritedToken ?? process.env[TOKEN_ENV];

  const started = Date.now();
  const reclaimedStale: number[] = [];

  if (inherited) {
    const s = snapshot(file);
    if (s.kind === 'held' && s.info.token === inherited && isPidAlive(s.info.pid)) {
      log(`${label}: lock already held by parent run pid ${s.info.pid} (${file})`);
      return { path: file, token: inherited, pid: s.info.pid, reentrant: true, waitedMs: 0, reclaimedStale, release: () => {} };
    }
  }

  const info: LockInfo = {
    pid: process.pid,
    token: randomBytes(16).toString('hex'),
    label,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
  };
  let lastLog = 0;
  let lastHolder = '';

  for (;;) {
    if (tryCreate(file, info)) break;
    const s = snapshot(file);
    if (s.kind === 'gone') continue;
    if (isStale(s, staleEmptyMs)) {
      const who =
        s.kind === 'held' ? `pid ${s.info.pid} (${s.info.label}, since ${s.info.startedAt}) is no longer alive` : 'lock file is unreadable';
      if (reapStale(file, s, staleEmptyMs)) {
        if (s.kind === 'held') reclaimedStale.push(s.info.pid);
        log(`removed stale stack lock ${file}: ${who}`);
      } else {
        await sleep(Math.min(pollMs, 200));
      }
      continue;
    }
    const waited = Date.now() - started;
    if (waited >= timeoutMs) {
      throw new Error(
        `[stack-lock] ${label}: timed out after ${Math.round(waited / 1000)} s waiting for another stack test run, ` +
          `${describeHolder(s)}. Lock file: ${file}. If that run is gone, delete the file.`,
      );
    }
    const holder = describeHolder(s);
    if (lastLog === 0 || holder !== lastHolder || Date.now() - lastLog >= logEveryMs) {
      log(
        `${label}: waiting for another stack test run, ${holder}; lock ${file}; waited ${Math.round(waited / 1000)} s, timeout ${Math.round(timeoutMs / 60_000)} min`,
      );
      lastLog = Date.now();
      lastHolder = holder;
    }
    await sleep(pollMs);
  }

  const waitedMs = Date.now() - started;
  let released = false;
  let uninstall: () => void = () => {};
  const release = (): void => {
    if (released) return;
    released = true;
    uninstall();
    try {
      releaseLockFile(file, info.token);
    } catch {
      // best effort during exit; a leftover becomes a stale lock the next run removes
    }
  };
  if (opts.exitHandlers !== false) uninstall = installExitHandlers(release);
  log(
    `${label}: acquired stack lock ${file} (pid ${process.pid}${waitedMs >= 1000 ? `, after waiting ${Math.round(waitedMs / 1000)} s` : ''})`,
  );
  return { path: file, token: info.token, pid: process.pid, reentrant: false, waitedMs, reclaimedStale, release };
}
