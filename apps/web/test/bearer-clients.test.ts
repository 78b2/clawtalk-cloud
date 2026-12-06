// Spec 21 §10, D11, D23 & §11.1 — bearer-only clients (U):
// - `credentials: 'include'` is for `/auth/*` only: `GET /telephony/credentials` sends the bearer token and no cookie.
// - The realtime client uses socket.io `/realtime`, websocket transport only, `auth` as a FUNCTION that fetches the
//   current token on every (re)connect (§12 "a WS socket reconnects with a fresh token through the auth function"),
//   and never puts the token in the URL.
//
// CONTRACT (QA, Sprint 3) for WP8, as built:
//   apps/web/src/lib/sip/credentials.ts      fetchTelephonyCredentials(api: string, accessToken: string)
//   apps/web/src/lib/realtime/client.ts      connectRealtime({ apiUrl, getToken, onConnectionChange, onCallEvent, onSessionRevoked })
import { afterEach, describe, expect, it, vi } from 'vitest';

const ioState = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; opts: Record<string, unknown> }>,
  handlers: new Map<string, (arg?: unknown) => void>(),
}));

vi.mock('socket.io-client', () => ({
  io: (url: string, opts: Record<string, unknown>) => {
    ioState.calls.push({ url, opts });
    return {
      on: (ev: string, fn: (arg?: unknown) => void) => {
        ioState.handlers.set(ev, fn);
      },
    };
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  ioState.calls.length = 0;
  ioState.handlers.clear();
});

describe('3 fetchTelephonyCredentials (bearer, never the cookie)', () => {
  it('GETs /telephony/credentials with `Authorization: Bearer`, no `credentials: include`, and `no-store`', async () => {
    const body = { sip: {}, turn: {}, ttlSeconds: 3600, expiresAt: 'x', turnExpiresAt: 'y', refreshAt: 'z' };
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const { fetchTelephonyCredentials } = await import('../src/lib/sip/credentials');
    await expect(fetchTelephonyCredentials('http://localhost:4000/', 'tok-123')).resolves.toEqual(body);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://localhost:4000/telephony/credentials');
    expect(url).not.toContain('tok-123');
    expect(init.method ?? 'GET').toBe('GET');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok-123');
    expect(init.credentials, 'only /auth/* may send the refresh cookie').not.toBe('include');
    expect(init.cache).toBe('no-store');
  });

  it('maps an error body to `CredentialError` with status and code (404 no_extension, 401, 503)', async () => {
    const { fetchTelephonyCredentials, CredentialError } = await import('../src/lib/sip/credentials');
    for (const [status, code] of [
      [404, 'no_extension'],
      [401, 'unauthorized'],
      [503, 'unavailable'],
    ] as const) {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: code }), { status }))),
      );
      const err = await fetchTelephonyCredentials('http://localhost:4000', 'tok').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CredentialError);
      expect((err as InstanceType<typeof CredentialError>).status).toBe(status);
      expect((err as InstanceType<typeof CredentialError>).code).toBe(code);
    }
  });
});

describe('3 connectRealtime (D23)', () => {
  it('connects to `<api>/realtime`, websocket only, token via an `auth` function called per handshake, never in the URL', async () => {
    const { connectRealtime } = await import('../src/lib/realtime/client');
    let n = 0;
    const getToken = vi.fn(() => Promise.resolve(`token-${++n}`));
    const changes: boolean[] = [];
    const revoked: unknown[] = [];
    connectRealtime({
      apiUrl: 'http://localhost:4000/',
      getToken,
      onConnectionChange: (c) => changes.push(c),
      onCallEvent: () => undefined,
      onSessionRevoked: (e) => revoked.push(e),
    });

    expect(ioState.calls).toHaveLength(1);
    const { url, opts } = ioState.calls[0]!;
    expect(url).toBe('http://localhost:4000/realtime');
    expect(opts.transports).toEqual(['websocket']);
    expect(JSON.stringify(opts)).not.toMatch(/token-/);
    expect(opts.query).toBeUndefined();
    expect(typeof opts.auth, '`auth` must be a function so every reconnect fetches a fresh token').toBe('function');

    // Each handshake asks for the CURRENT token (a reconnect after refresh sends the new one).
    const auth = opts.auth as (cb: (data: { token: string }) => void) => void;
    const first = await new Promise<{ token: string }>((resolve) => auth(resolve));
    const second = await new Promise<{ token: string }>((resolve) => auth(resolve));
    expect(first).toEqual({ token: 'token-1' });
    expect(second).toEqual({ token: 'token-2' });
    expect(getToken).toHaveBeenCalledTimes(2);

    ioState.handlers.get('connect')?.();
    ioState.handlers.get('session.revoked')?.({ reason: 'LOGOUT' });
    ioState.handlers.get('disconnect')?.();
    expect(changes).toEqual([true, false]);
    expect(revoked).toEqual([{ reason: 'LOGOUT' }]);
  });
});
