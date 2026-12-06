// Spec 21 §6 & §11.1 ESL client backoff & liveness (U, fake timers).
//
// CONTRACT (QA, Sprint 3) for WP4 (`apps/api/src/modules/telephony/esl/esl-connection.ts`):
// - Exports `ESL_LIVENESS_TIMEOUT_MS = 60_000`
// - Exports `computeBackoffMs(attempt: number, random?: () => number): number`
//     base = min(30_000, 1000 * 2**attempt), jitter ±20% -> [0.8 * base, 1.2 * base]
// - Exports `EslConnection` (over `node:net`, reconnects after 60 s of silence).
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ESL_LIVENESS_TIMEOUT_MS, EslConnection, computeBackoffMs } from '../../src/modules/telephony/esl/esl-connection.js';

describe('3 EslConnection backoff & liveness (D19)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('computes exponential backoff 1, 2, 4, 8, 16, 30, 30 s with ±20 % jitter bounds', () => {
    const expectedBases = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];
    for (let attempt = 0; attempt < expectedBases.length; attempt++) {
      const base = expectedBases[attempt]!;
      expect(computeBackoffMs(attempt, () => 0)).toBe(Math.round(base * 0.8));
      expect(computeBackoffMs(attempt, () => 0.5)).toBe(base);
      expect(computeBackoffMs(attempt, () => 1)).toBe(Math.round(base * 1.2));
    }
  });

  it('reconnects after 60 s without data (liveness timeout)', async () => {
    expect(ESL_LIVENESS_TIMEOUT_MS).toBe(60_000);
    vi.useFakeTimers();

    const sockets: Array<EventEmitter & { write: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; destroyed: boolean }> = [];
    const connect = vi.fn(() => {
      const sock = new EventEmitter() as EventEmitter & {
        write: ReturnType<typeof vi.fn>;
        destroy: ReturnType<typeof vi.fn>;
        destroyed: boolean;
      };
      sock.destroyed = false;
      sock.write = vi.fn();
      sock.destroy = vi.fn(() => {
        if (!sock.destroyed) {
          sock.destroyed = true;
          sock.emit('close');
        }
      });
      sockets.push(sock);
      return sock as never;
    });

    const conn = new EslConnection({
      host: '127.0.0.1',
      port: 8021,
      password: 'test-esl-password-0123456789abcdef',
      connect,
      random: () => 0.5,
    });
    conn.start();
    expect(sockets).toHaveLength(1);

    const s1 = sockets[0]!;
    s1.emit('connect');
    s1.emit('data', Buffer.from('Content-Type: auth/request\n\n'));
    s1.emit('data', Buffer.from('Content-Type: command/reply\nReply-Text: +OK accepted\n\n'));

    // Silence for 30 s + HEARTBEAT resets the 60 s timer.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s1.destroy).not.toHaveBeenCalled();
    const hb = JSON.stringify({ 'Event-Name': 'HEARTBEAT' });
    s1.emit('data', Buffer.from(`Content-Type: text/event-json\nContent-Length: ${Buffer.byteLength(hb)}\n\n${hb}`));

    await vi.advanceTimersByTimeAsync(59_000);
    expect(s1.destroy).not.toHaveBeenCalled();

    // Crossing 60 s since the last frame destroys the stale socket and schedules reconnect.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(s1.destroy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    conn.stop();
  });
});
