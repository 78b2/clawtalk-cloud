// Spec 21 §11.3 — ESL live against the running FreeSWITCH container (127.0.0.1:8021) (S).
import { execFile } from 'node:child_process';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { EslConnection } from '../../src/modules/telephony/esl/esl-connection.js';
import { loadStackHealth } from '../helpers/stack-helpers.js';
import { repoRoot } from '../helpers/env.js';

const hasLiveFs = () =>
  new Promise<boolean>((resolve) => {
    const pw = process.env.FS_ESL_PASSWORD ?? '';
    if (!pw) return resolve(false);
    const sock = net.connect({ host: '127.0.0.1', port: 8021 });
    const t = setTimeout(() => {
      sock.destroy();
      resolve(false);
    }, 1500);
    sock.once('connect', () => {
      clearTimeout(t);
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => {
      clearTimeout(t);
      resolve(false);
    });
  });

const composeRestartFs = () =>
  new Promise<void>((resolve, reject) => {
    execFile(
      'docker',
      ['compose', 'restart', 'freeswitch'],
      { cwd: repoRoot, timeout: 180_000, windowsHide: true },
      (err, _out, stderr) => {
        if (err) reject(new Error(`docker compose restart freeswitch failed: ${stderr || err.message}`));
        else resolve();
      },
    );
  });

const waitFor = async (fn: () => boolean, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out after ${timeoutMs} ms`);
};

describe('3 ESL live against FreeSWITCH (127.0.0.1:8021)', () => {
  it('connects, rejects wrong password, runs `api status`, receives HEARTBEAT, and reconnects within 35 s of FS restart', async (ctx) => {
    if (!(await hasLiveFs())) {
      if (process.env.CI) throw new Error('FreeSWITCH 127.0.0.1:8021 unreachable in CI');
      console.warn('[stack] SKIP "ESL live" — FreeSWITCH 127.0.0.1:8021 or FS_ESL_PASSWORD not available.');
      ctx.skip();
      return;
    }

    const password = process.env.FS_ESL_PASSWORD!;
    // Read before the restart, so the restore below keeps the stack in its compose mode.
    const { detectComposeMode, restoreService } = await loadStackHealth();
    const mode = await detectComposeMode();
    const wrong = new EslConnection({ host: '127.0.0.1', port: 8021, password: 'wrong-esl-password-0123456789abcdef' });
    const wrongAuth = new Promise<boolean>((resolve) => {
      wrong.on('authFailed', () => resolve(true));
    });
    wrong.start();
    expect(await wrongAuth).toBe(true);
    wrong.stop();

    const conn = new EslConnection({ host: '127.0.0.1', port: 8021, password });
    let heartbeats = 0;
    let disconnects = 0;
    let connects = 0;
    conn.on('event', (ev) => {
      if (ev['Event-Name'] === 'HEARTBEAT') heartbeats++;
    });
    conn.on('disconnected', () => disconnects++);
    conn.on('connected', () => connects++);
    try {
      conn.start();
      await waitFor(() => conn.isConnected, 10_000);
      const status = await conn.api('status');
      expect(status).toMatch(/\bUP\b/);

      // FreeSWITCH emits HEARTBEAT every 20 s (S12).
      await waitFor(() => heartbeats >= 1, 25_000);

      // Restart FreeSWITCH -> reconnect within 35 s.
      const restartStarted = Date.now();
      const connectsBefore = connects;
      await composeRestartFs();
      // Non-vacuous: the restart must have dropped the socket and a NEW connection must have been made.
      await waitFor(
        () => disconnects >= 1 && connects > connectsBefore && conn.isConnected,
        Math.max(1_000, restartStarted + 35_000 - Date.now()),
      );
      expect(disconnects).toBeGreaterThanOrEqual(1);
      expect(await conn.api('status')).toMatch(/\bUP\b/);
    } finally {
      conn.stop();
      // Robustness rule: whatever happened above, FreeSWITCH is back up and healthy for the next suite.
      await restoreService('freeswitch', mode);
    }
  }, 420_000);
});
