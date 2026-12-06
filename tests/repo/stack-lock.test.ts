// Behaviour of the cross-process stack lock (helpers/stack-lock.ts). Every test uses its own temp lock path, never
// the real one, so this runs safely next to a live smoke/E2E run. Cross-process cases spawn real Node children that
// load stack-lock.ts through Node's type stripping (the same way the E2E wrapper does).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireStackLock, isPidAlive, readLock, releaseLockFile, type StackLockHandle } from '../helpers/stack-lock.js';
import { fromRoot } from '../helpers/repo.js';

let dir: string;
let lockPath: string;
const handles: StackLockHandle[] = [];
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'azid-lock-test-'));
  lockPath = path.join(dir, 'azidtalk-stack.lock');
});
afterEach(() => {
  for (const h of handles.splice(0)) h.release();
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const acquire = async (opts: Parameters<typeof acquireStackLock>[0] = {}): Promise<StackLockHandle> => {
  const h = await acquireStackLock({ path: lockPath, pollMs: 50, exitHandlers: false, log: () => {}, inheritedToken: '', ...opts });
  handles.push(h);
  return h;
};

/** A pid that certainly is not running: a node process that has already exited. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const pid = Number(r.stdout);
  expect(isPidAlive(pid)).toBe(false);
  return pid;
}

/** Child Node process that takes the lock, prints ACQUIRED, then follows `mode`. */
function lockChild(mode: 'hold-then-exit' | 'hang' | 'throw', holdMs = 1500): { child: ChildProcess; acquired: Promise<number> } {
  const script = path.join(dir, 'child.mjs');
  const mod = pathToFileURL(fromRoot('tests', 'helpers', 'stack-lock.ts')).href;
  writeFileSync(
    script,
    [
      `import { acquireStackLock } from ${JSON.stringify(mod)};`,
      `await acquireStackLock({ path: ${JSON.stringify(lockPath)}, label: 'child', pollMs: 50, log: () => {} });`,
      `process.stdout.write('ACQUIRED ' + process.pid + '\\n');`,
      mode === 'hold-then-exit' ? `setTimeout(() => process.exit(0), ${holdMs});` : '',
      mode === 'hang' ? `setInterval(() => {}, 1000);` : '',
      mode === 'throw' ? `setTimeout(() => { throw new Error('boom'); }, ${holdMs});` : '',
    ].join('\n'),
  );
  const env = { ...process.env };
  delete env.AZID_STACK_LOCK_TOKEN;
  const child = spawn(process.execPath, [script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let err = '';
  child.stderr!.on('data', (d) => (err += String(d)));
  const acquired = new Promise<number>((resolve, reject) => {
    let buf = '';
    child.stdout!.on('data', (d) => {
      buf += String(d);
      const m = /ACQUIRED (\d+)/.exec(buf);
      if (m) resolve(Number(m[1]));
    });
    child.on('exit', (code) => reject(new Error(`child exited (${code}) before acquiring: ${err}`)));
  });
  return { child, acquired };
}

const exited = (c: ChildProcess) => new Promise<void>((r) => (c.exitCode !== null ? r() : c.once('exit', () => r())));

describe('stack lock: single process', () => {
  it('creates the lock file atomically with our pid, and release removes it (idempotent)', async () => {
    const h = await acquire({ label: 'unit' });
    expect(h.reentrant).toBe(false);
    const info = readLock(lockPath);
    expect(info).toMatchObject({ pid: process.pid, label: 'unit', token: h.token });
    h.release();
    expect(existsSync(lockPath)).toBe(false);
    h.release();
  });

  it('a second acquirer waits with a clear log line naming the holder pid, then gets the lock on release', async () => {
    const first = await acquire({ label: 'first' });
    const logs: string[] = [];
    const second = acquire({ label: 'second', log: (m) => logs.push(m) });
    let done = false;
    void second.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 300));
    expect(done, 'second must still be waiting').toBe(false);
    expect(logs.join('\n')).toMatch(new RegExp(`waiting for another stack test run, pid ${process.pid}\\b`));
    first.release();
    const h2 = await second;
    expect(h2.waitedMs).toBeGreaterThanOrEqual(250);
    expect(readLock(lockPath)?.token).toBe(h2.token);
  });

  it('gives up after the timeout with an error naming the holder', async () => {
    await acquire({ label: 'holder' });
    await expect(acquire({ timeoutMs: 200 })).rejects.toThrow(new RegExp(`timed out .* pid ${process.pid}\\b`));
  });

  it('removes a stale lock whose pid is no longer alive, and logs it', async () => {
    const pid = deadPid();
    writeFileSync(lockPath, JSON.stringify({ pid, token: 'dead', label: 'killed run', host: 'x', startedAt: 'then' }));
    const logs: string[] = [];
    const h = await acquire({ log: (m) => logs.push(m), timeoutMs: 2000 });
    expect(h.reclaimedStale).toEqual([pid]);
    expect(logs.join('\n')).toMatch(new RegExp(`removed stale stack lock .*pid ${pid} .*no longer alive`));
    expect(readLock(lockPath)?.pid).toBe(process.pid);
  });

  it('an unreadable lock file is stale only once it is older than staleEmptyMs', async () => {
    writeFileSync(lockPath, '');
    await expect(acquire({ timeoutMs: 200, staleEmptyMs: 60_000 })).rejects.toThrow(/timed out/);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lockPath, old, old);
    const h = await acquire({ timeoutMs: 2000, staleEmptyMs: 60_000 });
    expect(readLock(lockPath)?.token).toBe(h.token);
  });

  it('release never deletes a lock that is no longer ours', async () => {
    const h = await acquire();
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'someone-else', label: 'other', host: 'x', startedAt: 'now' }));
    h.release();
    expect(readLock(lockPath)?.token).toBe('someone-else');
    expect(releaseLockFile(lockPath, 'not-it')).toBe(false);
    expect(releaseLockFile(lockPath, 'someone-else')).toBe(true);
  });

  it('is re-entrant for a child that inherits the holder token (E2E wrapper -> Playwright globalSetup)', async () => {
    const parent = await acquire({ label: 'wrapper' });
    const child = await acquire({ inheritedToken: parent.token, timeoutMs: 200 });
    expect(child.reentrant).toBe(true);
    child.release();
    expect(readLock(lockPath)?.token).toBe(parent.token);
  });

  it('an inherited token that does not match the holder does not bypass the lock', async () => {
    await acquire();
    await expect(acquire({ inheritedToken: 'stale-token', timeoutMs: 200 })).rejects.toThrow(/timed out/);
  });
});

describe('stack lock: across processes', () => {
  it('a waiting process gets the lock once the holder process exits normally (exit handler releases)', async () => {
    const { child, acquired } = lockChild('hold-then-exit', 1500);
    const childPid = await acquired;
    const logs: string[] = [];
    const h = await acquire({ log: (m) => logs.push(m), timeoutMs: 20_000 });
    await exited(child);
    expect(logs.join('\n')).toMatch(new RegExp(`waiting for another stack test run, pid ${childPid}\\b`));
    expect(h.waitedMs).toBeGreaterThan(500);
    expect(h.reclaimedStale).toEqual([]); // released cleanly, not reaped
  }, 30_000);

  it('a holder that dies from an uncaught error still releases', async () => {
    const { child, acquired } = lockChild('throw', 300);
    await acquired;
    await exited(child);
    expect(child.exitCode).not.toBe(0);
    expect(existsSync(lockPath)).toBe(false);
  }, 30_000);

  it('a hard-killed holder leaves a stale lock that the next acquirer removes', async () => {
    const { child, acquired } = lockChild('hang');
    const childPid = await acquired;
    child.kill('SIGKILL');
    await exited(child);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(childPid);
    const h = await acquire({ timeoutMs: 10_000 });
    expect(h.reclaimedStale).toEqual([childPid]);
  }, 30_000);
});
