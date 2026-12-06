// Spec 20 §10.3 Smoke — TURN (coturn, D2/D7/D9). A Node TURN client (Allocate + CreatePermission, long-term
// credentials) instead of `turnutils_uclient`, whose output format is unverified ([U] §13).
// Probe slot for this file (helpers/probe-ips.ts): turnEdge -> coturn (3478 UDP/TCP, TLS on 443 inside the stack).
// Dev mode additionally checks the host publishes (3478 UDP/TCP, TLS 5349). Nothing here mutates state.
import { randomBytes } from 'node:crypto';
import { beforeAll, expect, it } from 'vitest';
import { describeWithDocker, ensureStackUp, publishedPorts } from '../helpers/docker.js';
import { PROBE_IPS, TARGET_IPS } from '../helpers/probe-ips.js';
import {
  COTURN_EDGE_IP,
  FS_VOICE_IP,
  KAMAILIO_EDGE_IP,
  RTPENGINE_EDGE_IP,
  ephemeral,
  hostProbe,
  out,
  probe,
  turnSecret,
} from '../helpers/stack.js';

const EDGE = PROBE_IPS.turnEdge;
const DATA_PEER_IP = TARGET_IPS.dataPeer;

interface TurnResult {
  challenge?: number | string | null;
  realm?: string;
  allocate?: 'ok' | number | null;
  permissions?: Record<string, 'ok' | number | null>;
  error?: string;
}

const INSIDE = [
  { transport: 'udp', host: COTURN_EDGE_IP, port: 3478 },
  { transport: 'tcp', host: COTURN_EDGE_IP, port: 3478 },
  { transport: 'tls', host: COTURN_EDGE_IP, port: 443 },
];
const HOST = [
  { transport: 'udp', host: '127.0.0.1', port: 3478 },
  { transport: 'tcp', host: '127.0.0.1', port: 3478 },
  { transport: 'tls', host: '127.0.0.1', port: 5349 },
];

async function devPublished(): Promise<boolean> {
  return '5349/tcp' in (await publishedPorts('coturn')) || '443/tcp' in (await publishedPorts('coturn'));
}

await describeWithDocker('2 Smoke: TURN', () => {
  beforeAll(async () => {
    const up = await ensureStackUp();
    if (up.code !== 0) throw new Error(`stack did not come up: ${out(up)}`);
  });

  it('allocation with a valid credential succeeds over UDP, TCP and TLS', async () => {
    const cred = ephemeral('devtest-1001', turnSecret());
    const req = { cmd: 'turn', username: cred.authUser, password: cred.password, servername: 'localhost', peers: [] };
    const inside = await probe<Record<string, TurnResult>>(EDGE, { ...req, transports: INSIDE });
    for (const t of ['udp', 'tcp', 'tls']) {
      expect(inside[t]!.challenge, `${t}: ${JSON.stringify(inside[t])}`).toBe(401);
      expect(inside[t]!.realm).toBe('azidtalk.local');
      expect(inside[t]!.allocate, `${t}: ${JSON.stringify(inside[t])}`).toBe('ok');
    }
    if (await devPublished()) {
      const host = await hostProbe<Record<string, TurnResult>>({ ...req, transports: HOST });
      for (const t of ['udp', 'tcp', 'tls']) expect(host[t]!.allocate, `host ${t}: ${JSON.stringify(host[t])}`).toBe('ok');
    } else {
      console.warn('[smoke] TURN host-publish check skipped: base compose publishes nothing.');
    }
  });

  it('TURN over TLS (coturn 443) accepts TLS 1.2 and 1.3 and refuses TLS 1.0 and 1.1', async () => {
    const r = await probe<{
      results: Record<string, { ok: boolean; tcpConnected: boolean; protocol?: string; error?: string }>;
    }>(EDGE, { cmd: 'tls-versions', host: COTURN_EDGE_IP, port: 443 });
    for (const v of ['TLSv1.2', 'TLSv1.3']) {
      expect(r.results[v]!.ok, `${v}: ${r.results[v]!.error}`).toBe(true);
      expect(r.results[v]!.protocol).toBe(v);
    }
    for (const v of ['TLSv1', 'TLSv1.1']) {
      expect(r.results[v]!.ok, `${v} was accepted by coturn`).toBe(false);
      // Server-side refusal: TCP was up, and the client was able to offer the version (SECLEVEL=0).
      expect(r.results[v]!.tcpConnected, `${v}: 443 not reachable (${r.results[v]!.error})`).toBe(true);
      expect(r.results[v]!.error ?? '', v).not.toMatch(/NO_PROTOCOLS_AVAILABLE|no protocols available/i);
    }
  });

  it('a bad credential -> 401', async () => {
    const good = ephemeral('devtest-1001', turnSecret());
    const cases = [
      { username: good.authUser, password: randomBytes(20).toString('base64') },
      ephemeral('devtest-1001', turnSecret(), -60), // expired
      { username: good.authUser, password: ephemeral('devtest-1001', randomBytes(32).toString('hex')).password }, // other secret
    ].map((c) => ({ username: 'authUser' in c ? c.authUser : c.username, password: c.password }));
    for (const c of cases) {
      const r = await probe<Record<string, TurnResult>>(EDGE, { cmd: 'turn', ...c, servername: 'localhost', transports: [INSIDE[0]] });
      expect(r['udp']!.challenge, JSON.stringify(r)).toBe(401);
      expect(r['udp']!.allocate, JSON.stringify(r)).toBe(401);
    }
  });

  it('permission to `10.0.10.11` -> 403. Permission to `10.0.20.20` -> OK.', async () => {
    const cred = ephemeral('devtest-1001', turnSecret());
    const r = await probe<Record<string, TurnResult>>(EDGE, {
      cmd: 'turn',
      username: cred.authUser,
      password: cred.password,
      servername: 'localhost',
      peers: [RTPENGINE_EDGE_IP, FS_VOICE_IP, DATA_PEER_IP, '127.0.0.1', KAMAILIO_EDGE_IP],
      transports: [INSIDE[1]],
    });
    const perms = r['tcp']!.permissions ?? {};
    expect(r['tcp']!.allocate, JSON.stringify(r)).toBe('ok');
    expect(perms[RTPENGINE_EDGE_IP]).toBe('ok');
    expect(perms[FS_VOICE_IP]).toBe(403);
    // Other private targets are refused too (Postgres on data, loopback, Kamailio).
    expect(perms[DATA_PEER_IP]).toBe(403);
    expect(perms['127.0.0.1']).toBe(403);
    expect(perms[KAMAILIO_EDGE_IP]).toBe(403);
  });

  it('relay scope: permission to public `1.1.1.1` and `8.8.8.8` -> 403; `10.0.20.20` -> OK', async () => {
    const cred = ephemeral('devtest-1001', turnSecret());
    const r = await probe<Record<string, TurnResult>>(EDGE, {
      cmd: 'turn',
      username: cred.authUser,
      password: cred.password,
      servername: 'localhost',
      peers: ['1.1.1.1', '8.8.8.8', RTPENGINE_EDGE_IP],
      transports: [INSIDE[0]],
    });
    const perms = r['udp']!.permissions ?? {};
    expect(r['udp']!.allocate, JSON.stringify(r)).toBe('ok');
    expect(perms['1.1.1.1'], JSON.stringify(perms)).toBe(403);
    expect(perms['8.8.8.8'], JSON.stringify(perms)).toBe(403);
    expect(perms[RTPENGINE_EDGE_IP], JSON.stringify(perms)).toBe('ok');
  });

  it('no TCP relays: an RFC 6062 Allocate (REQUESTED-TRANSPORT=TCP) with a valid credential -> 442 or 403', async () => {
    const cred = ephemeral('devtest-1001', turnSecret());
    const r = await probe<Record<string, TurnResult>>(EDGE, {
      cmd: 'turn',
      username: cred.authUser,
      password: cred.password,
      servername: 'localhost',
      requestedTransport: 6,
      transports: [INSIDE[1]],
    });
    expect(r['tcp']!.challenge, JSON.stringify(r)).toBe(401);
    expect([442, 403], `TCP relay allocation: ${JSON.stringify(r)}`).toContain(r['tcp']!.allocate);
  });
});
