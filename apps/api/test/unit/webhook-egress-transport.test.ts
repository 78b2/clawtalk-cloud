// Sprint 11 (task 6.8, D5): the pinned transport, exercised on real sockets. The policy (webhook-egress.test.ts) decides
// WHICH address may be used; these tests prove the connection goes to that address and nowhere else, that nothing is
// followed, nothing is read past the status, and nothing secret is sent. The server is 127.0.0.1 on purpose: the policy
// refuses loopback, so the transport is called directly here, never through postWebhookSafely.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sendPinned } from '../../src/modules/webhooks/webhook-egress.js';

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let server: http.Server;
let port: number;
let seen: Seen[] = [];
let respond: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => res.end('{}');

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      respond(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen = [];
  respond = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  };
});

const request = (over: Partial<Parameters<typeof sendPinned>[0]> = {}) => ({
  protocol: 'http:' as const,
  hostname: 'pinned-host.invalid',
  port,
  path: '/hook',
  address: '127.0.0.1',
  family: 4 as const,
  body: '{"callUuid":"x"}',
  signal: new AbortController().signal,
  ...over,
});

describe('sendPinned: the connection is pinned to the address it was given', () => {
  it('connects to the given address even though the hostname does not resolve', async () => {
    // `pinned-host.invalid` cannot be looked up; only the pinned address can answer. A resolver call would fail here.
    const res = await sendPinned(request());
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.host).toBe(`pinned-host.invalid:${port}`);
  });

  it('sends the JSON body exactly, with POST and its length', async () => {
    await sendPinned(request({ body: '{"callUuid":"0b1f2c3d-0000-4000-8000-000000000001","tenantSlug":"devtest"}' }));
    expect(seen[0]!.method).toBe('POST');
    expect(seen[0]!.url).toBe('/hook');
    expect(seen[0]!.body).toBe('{"callUuid":"0b1f2c3d-0000-4000-8000-000000000001","tenantSlug":"devtest"}');
    expect(Number(seen[0]!.headers['content-length'])).toBe(Buffer.byteLength(seen[0]!.body));
  });
});

describe('sendPinned: nothing is followed, nothing secret is sent, nothing past the status is read', () => {
  it('a redirect is returned as its status and the Location is never requested', async () => {
    respond = (_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${port}/elsewhere` });
      res.end();
    };
    const res = await sendPinned(request());
    expect(res.status).toBe(302);
    expect(seen.map((s) => s.url)).toEqual(['/hook']);
  });

  it('sends only the fixed headers: no Authorization, no Cookie, no proxy credentials, no custom headers', async () => {
    await sendPinned(request());
    const names = Object.keys(seen[0]!.headers).sort();
    const allowed = ['accept', 'connection', 'content-length', 'content-type', 'host', 'user-agent'];
    expect(names.filter((n) => !allowed.includes(n))).toEqual([]);
    for (const secret of ['authorization', 'cookie', 'proxy-authorization', 'x-api-key']) {
      expect(seen[0]!.headers[secret]).toBeUndefined();
    }
    expect(seen[0]!.headers['content-type']).toBe('application/json');
  });

  it('a large body is not read: the status decides, and the call is not held for the whole body', async () => {
    respond = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      // 16 MB that never ends: if the client read it all, this request would never finish.
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      const pump = setInterval(() => {
        if (!res.write(chunk)) return;
      }, 1);
      res.on('close', () => clearInterval(pump));
    };
    const started = Date.now();
    const res = await sendPinned(request());
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a server that never answers is cut off when the signal aborts', async () => {
    respond = () => undefined; // hold the request open
    const ctrl = new AbortController();
    const started = Date.now();
    const pending = sendPinned(request({ signal: ctrl.signal }));
    setTimeout(() => ctrl.abort(), 300);
    await expect(pending).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('an already aborted signal sends nothing', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(sendPinned(request({ signal: ctrl.signal }))).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });
});
