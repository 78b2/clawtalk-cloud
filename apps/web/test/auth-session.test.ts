// Spec 21 §10, D10 & §11.1 — AuthSessionStore (`navigator.locks`, 409 retry once, BroadcastChannel logout) (U).
//
// CONTRACT (QA, Sprint 3) for WP8 (`apps/web/src/lib/auth/session.ts`):
// - Exports `class AuthSessionStore`:
//     constructor(opts?: { apiUrl?: string; fetchImpl?: typeof fetch; locks?: LockManager; channelName?: string; sleepMs?: (ms: number) => Promise<void> })
//     login(email: string, password: string): Promise<AuthSessionResponse>
//     refresh(): Promise<AuthSessionResponse | null>
//     getAccessToken(): Promise<string | null>
//     logout(): Promise<void>
//     getUser(): AuthUser | null
//     dispose(): void
//
// KNOWN LIMIT (documented residual, deliberately untested): logout in ANOTHER tab. The logging-out tab unregisters its
// own softphone first (D4), then `POST /auth/logout` revokes the session and writes the F5 cutoff, then it broadcasts
// `{ type: 'logout' }` on `azid-auth`. The other tab disposes its softphone on that message (auth-gate.tsx), but by
// then its credential is already revoked, so Kamailio refuses its un-REGISTER (403) and its binding stays in usrloc
// until it expires: within the registration expiry, <= 300 s (spec 21 D4 and the §12 residual "a stolen credential
// keeps receiving inbound calls for <= 300 s"). No test asserts faster removal for the other tab's binding.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthSessionStore } from '../src/lib/auth/session';

const user = {
  id: 'u1',
  tenantId: '00000000-0000-4000-8000-00000000d001',
  tenantSlug: 'devtest',
  role: 'AGENT' as const,
  firstName: 'Dev',
  lastName: '1001',
  extension: '1001',
};

describe('3 AuthSessionStore (D10, §10)', () => {
  it('serializes refresh under `navigator.locks` (`azid-auth-refresh`) and retries once after 250 ms on 409', async () => {
    const lockCalls: string[] = [];
    const locks = {
      request: vi.fn(async (name: string, cb: () => Promise<unknown>) => {
        lockCalls.push(name);
        return cb();
      }),
    } as unknown as LockManager;

    const sleepCalls: number[] = [];
    let attempt = 0;
    const fetchMock = vi.fn<typeof fetch>(() => {
      attempt++;
      if (attempt === 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'refresh_race' }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            accessToken: 'jwt-after-retry',
            accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
            user,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });
    const fetchImpl = fetchMock as unknown as typeof fetch;

    const store = new AuthSessionStore({
      apiUrl: 'http://localhost:4000',
      fetchImpl,
      locks,
      sleepMs: (ms) => {
        sleepCalls.push(ms);
        return Promise.resolve();
      },
    });

    const session = await store.refresh();
    expect(session?.accessToken).toBe('jwt-after-retry');
    expect(lockCalls).toEqual(['azid-auth-refresh']);
    expect(sleepCalls).toEqual([250]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({
      method: 'POST',
      credentials: 'include',
      headers: { 'x-azid-csrf': '1' },
    });

    // Cached token is returned without refreshing while > 60 s remain.
    expect(await store.getAccessToken()).toBe('jwt-after-retry');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it('refreshes proactively when < 60 s remain and clears memory + broadcasts on logout', async () => {
    const messages: unknown[] = [];
    const origBC = globalThis.BroadcastChannel;
    class FakeBC {
      onmessage: ((e: MessageEvent) => void) | null = null;
      constructor(public readonly name: string) {}
      postMessage(msg: unknown) {
        messages.push({ name: this.name, msg });
      }
      close() {}
    }
    vi.stubGlobal('BroadcastChannel', FakeBC);

    try {
      let step = 0;
      const fetchImpl = vi.fn<typeof fetch>((url: RequestInfo | URL) => {
        step++;
        const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (u.endsWith('/auth/login')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                accessToken: 'short-lived-token',
                accessTokenExpiresAt: new Date(Date.now() + 30_000).toISOString(), // < 60 s
                user,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        if (u.endsWith('/auth/refresh')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                accessToken: 'refreshed-token',
                accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
                user,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      }) as unknown as typeof fetch;

      const store = new AuthSessionStore({
        apiUrl: 'http://localhost:4000',
        fetchImpl,
        locks: { request: (_n: string, cb: () => Promise<unknown>) => cb() } as unknown as LockManager,
      });

      await store.login('devtest-1001@example.invalid', 'pw');
      // Only 30 s left -> getAccessToken() refreshes immediately.
      expect(await store.getAccessToken()).toBe('refreshed-token');
      expect(step).toBe(2);

      await store.logout();
      expect(store.getUser()).toBeNull();
      expect(messages).toContainEqual({ name: 'azid-auth', msg: { type: 'logout' } });
      store.dispose();
    } finally {
      vi.stubGlobal('BroadcastChannel', origBC);
    }
  });

  // Security finding L3: a race that persists past the 250 ms retry is not a two-tab race. The store waits out the
  // server's 10 s race window (11 000 ms) and presents the cookie once more, so a theft surfaces as REFRESH_REUSE.
  it('L3: 409, 409, 409, 200 -> sleeps [250, 11000], exactly 3 fetches, and the third 409 ends the refresh (no token)', async () => {
    const statuses = [409, 409, 409, 200];
    const fetchMock = vi.fn<typeof fetch>(() => {
      const status = statuses.shift() ?? 500;
      const body =
        status === 200
          ? { accessToken: 'never-used', accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(), user }
          : { error: 'refresh_race' };
      return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
    });
    const sleepCalls: number[] = [];
    const store = new AuthSessionStore({
      apiUrl: 'http://localhost:4000',
      fetchImpl: fetchMock as unknown as typeof fetch,
      locks: { request: (_n: string, cb: () => Promise<unknown>) => cb() } as unknown as LockManager,
      sleepMs: (ms) => {
        sleepCalls.push(ms);
        return Promise.resolve();
      },
    });
    const session = await store.refresh();
    expect(sleepCalls).toEqual([250, 11_000]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const urlOf = (input: RequestInfo | URL) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    for (const call of fetchMock.mock.calls) expect(urlOf(call[0])).toBe('http://localhost:4000/auth/refresh');
    // The 4th response (200) is never requested: the third 409 is final.
    expect(statuses).toEqual([200]);
    expect(session).toBeNull();
    expect(store.getUser()).toBeNull();
    store.dispose();
  });

  // Security finding L7: the HttpOnly refresh cookie can only be cleared by the server. A logout the API did not
  // confirm must keep the user signed in (and say so), never pretend: otherwise the next visitor on a shared PC is
  // silently signed back in by the still-valid cookie.
  describe('L7: logout() only clears and broadcasts after the API confirmed', () => {
    const loginOk = () =>
      new Response(JSON.stringify({ accessToken: 'tok', accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(), user }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    async function setup(logoutOutcomes: Array<number | 'network'>) {
      const messages: unknown[] = [];
      class FakeBC {
        onmessage: ((e: MessageEvent) => void) | null = null;
        constructor(public readonly name: string) {}
        postMessage(msg: unknown) {
          messages.push(msg);
        }
        close() {}
      }
      vi.stubGlobal('BroadcastChannel', FakeBC);
      const logoutCalls: string[] = [];
      const fetchImpl = vi.fn<typeof fetch>((url: RequestInfo | URL) => {
        const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (u.endsWith('/auth/login')) return Promise.resolve(loginOk());
        logoutCalls.push(u);
        const next = logoutOutcomes.shift();
        if (next === 'network') return Promise.reject(new TypeError('Failed to fetch'));
        return Promise.resolve(new Response(next === 204 ? null : JSON.stringify({ error: 'x' }), { status: next ?? 500 }));
      }) as unknown as typeof fetch;
      const store = new AuthSessionStore({ apiUrl: 'http://localhost:4000', fetchImpl });
      const seen: Array<unknown> = [];
      store.subscribe((u) => seen.push(u));
      await store.login('devtest-1001@example.invalid', 'pw');
      return { store, messages, logoutCalls, seen };
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    for (const [label, outcome, status] of [
      ['network error', 'network', null],
      ['503', 503, 503],
      ['403', 403, 403],
    ] as const) {
      it(`${label}: rejects with LogoutFailedError (status ${String(status)}), user stays set, nothing broadcast`, async () => {
        const { LogoutFailedError } = await import('../src/lib/auth/session');
        const { store, messages, logoutCalls, seen } = await setup([outcome]);
        const err = await store.logout().then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(LogoutFailedError);
        expect((err as InstanceType<typeof LogoutFailedError>).status).toBe(status);
        expect(logoutCalls).toEqual(['http://localhost:4000/auth/logout']);
        expect(store.getUser()).toEqual(user);
        expect(seen, 'no listener was told the user is gone').not.toContain(null);
        expect(messages).toEqual([]);
        // The access token is kept as well (still signed in).
        expect(await store.getAccessToken()).toBe('tok');
        store.dispose();
      });
    }

    it('a retry that gets 204 clears the user and broadcasts exactly once', async () => {
      const { LogoutFailedError } = await import('../src/lib/auth/session');
      const { store, messages, logoutCalls, seen } = await setup([503, 204]);
      await expect(store.logout()).rejects.toBeInstanceOf(LogoutFailedError);
      expect(store.getUser()).toEqual(user);
      expect(messages).toEqual([]);

      await expect(store.logout()).resolves.toBeUndefined();
      expect(logoutCalls).toHaveLength(2);
      expect(store.getUser()).toBeNull();
      expect(seen.at(-1)).toBeNull();
      expect(messages).toEqual([{ type: 'logout' }]);
      store.dispose();
    });
  });
});
