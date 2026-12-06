import {
  AUTH_BROADCAST_CHANNEL,
  AUTH_REFRESH_LOCK_NAME,
  type ApiErrorCode,
  type AuthSessionResponse,
  type AuthUser,
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
} from '@azidtalk/shared-types';

const REFRESH_BEFORE_EXPIRY_MS = 60_000;
const RACE_RETRY_DELAY_MS = 250;
/**
 * Wait after a SECOND 409 `refresh_race` before the final retry (Sprint 3 security finding L3). Must exceed the
 * server's 10 s race window (`REFRESH_TOKEN_RACE_WINDOW_MS` in apps/api refresh-token.ts). A legitimate race clears
 * within 250 ms; a race that persists means someone else rotated our cookie (theft). Presenting it again after the
 * window makes the server classify it as REFRESH_REUSE and revoke the whole session, the thief's successor included,
 * instead of us silently dropping to /login and leaving the stolen session alive.
 */
export const RACE_REUSE_PROBE_DELAY_MS = 11_000;

/** `POST /auth/logout` did not complete: the HttpOnly refresh cookie may still be set (L7). */
export class LogoutFailedError extends Error {
  constructor(readonly status: number | null) {
    super(status === null ? 'logout_network_error' : `logout_http_${status}`);
    this.name = 'LogoutFailedError';
  }
}

export class AuthApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode | (string & {}),
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.name = 'AuthApiError';
  }
}

export interface AuthSessionStoreOptions {
  apiUrl?: string;
  fetchImpl?: typeof fetch;
  locks?: LockManager;
  channelName?: string;
  sleepMs?: (ms: number) => Promise<void>;
}

type SessionListener = (user: AuthUser | null) => void;
type LogoutListener = () => void;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultApiUrl(): string {
  return (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000').replace(/\/+$/, '');
}

/**
 * Memory-only access JWT holder paired with HttpOnly refresh-cookie rotation, cross-tab `navigator.locks`
 * serialization (D10 retry once on 409), and `BroadcastChannel` logout sync (spec 21 §10).
 */
export class AuthSessionStore {
  private readonly apiUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly locks?: LockManager;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly channel?: BroadcastChannel;
  private readonly listeners = new Set<SessionListener>();
  private readonly logoutListeners = new Set<LogoutListener>();

  private accessToken: string | null = null;
  private accessTokenExpiresAtMs = 0;
  private user: AuthUser | null = null;
  private inflight?: Promise<AuthSessionResponse | null>;

  constructor(opts: AuthSessionStoreOptions = {}) {
    this.apiUrl = (opts.apiUrl ?? defaultApiUrl()).replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.locks = opts.locks ?? (typeof globalThis.navigator !== 'undefined' ? globalThis.navigator.locks : undefined);
    this.sleepMs = opts.sleepMs ?? defaultSleep;

    if (typeof globalThis.BroadcastChannel === 'function') {
      const ch = new globalThis.BroadcastChannel(opts.channelName ?? AUTH_BROADCAST_CHANNEL);
      ch.onmessage = (event: MessageEvent) => {
        const msg = event.data as { type?: unknown } | null;
        if (msg?.type === 'logout') {
          this.clearLocal();
          for (const cb of this.logoutListeners) cb();
        }
      };
      this.channel = ch;
    }
  }

  getUser(): AuthUser | null {
    return this.user;
  }

  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onRemoteLogout(listener: LogoutListener): () => void {
    this.logoutListeners.add(listener);
    return () => {
      this.logoutListeners.delete(listener);
    };
  }

  async login(email: string, password: string): Promise<AuthSessionResponse> {
    const res = await this.fetchImpl(`${this.apiUrl}/auth/login`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
      },
      body: JSON.stringify({ email, password }),
      cache: 'no-store',
    });
    if (!res.ok) {
      let code = 'invalid_credentials';
      try {
        const body = (await res.json()) as { error?: string };
        if (typeof body.error === 'string') code = body.error;
      } catch {
        // Keep generic code when body is unreadable
      }
      const retryRaw = res.headers.get('retry-after');
      const retryAfter = retryRaw ? Number(retryRaw) : undefined;
      throw new AuthApiError(res.status, code, Number.isFinite(retryAfter) ? retryAfter : undefined);
    }
    const session = (await res.json()) as AuthSessionResponse;
    this.applySession(session);
    return session;
  }

  /**
   * Rotates the refresh cookie. Concurrent callers in this tab share one request; other tabs are serialized by
   * `navigator.locks` so they never present the same cookie twice (D10). A 409 `refresh_race` is retried after
   * 250 ms; a second 409 is retried once more after `RACE_REUSE_PROBE_DELAY_MS` (> the 10 s server window, L3).
   */
  refresh(): Promise<AuthSessionResponse | null> {
    this.inflight ??= this.refreshOnce().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async refreshOnce(): Promise<AuthSessionResponse | null> {
    const run = async (): Promise<AuthSessionResponse | null> => {
      let res: Response;
      try {
        res = await this.postRefresh();
        if (res.status === 409) {
          await this.sleepMs(RACE_RETRY_DELAY_MS);
          res = await this.postRefresh();
        }
        if (res.status === 409) {
          // Still racing after 250 ms: not a normal two-tab race. Wait out the server's window (still holding the
          // cross-tab lock, so no other tab presents the cookie meanwhile) and retry once. A theft now surfaces as
          // 401 REFRESH_REUSE with the session revoked server-side (L3).
          await this.sleepMs(RACE_REUSE_PROBE_DELAY_MS);
          res = await this.postRefresh();
        }
      } catch {
        // API unreachable: no token. The caller treats it like a failed refresh (AuthGate goes to /login).
        return null;
      }
      if (!res.ok) {
        this.clearLocal();
        return null;
      }
      const session = (await res.json()) as AuthSessionResponse;
      this.applySession(session);
      return session;
    };

    if (this.locks) {
      return this.locks.request(AUTH_REFRESH_LOCK_NAME, run);
    }
    return run();
  }

  async getAccessToken(): Promise<string | null> {
    if (this.accessToken !== null && this.accessTokenExpiresAtMs - Date.now() > REFRESH_BEFORE_EXPIRY_MS) {
      return this.accessToken;
    }
    const refreshed = await this.refresh();
    return refreshed?.accessToken ?? null;
  }

  /**
   * Revokes the session server-side. Local state is cleared and other tabs are notified ONLY when the API confirms
   * (2xx). On a network error or non-2xx it throws `LogoutFailedError` and keeps the user signed in: the HttpOnly
   * refresh cookie can only be cleared by the server, so pretending to be logged out would let the next visitor on a
   * shared PC be silently signed back in (L7). The endpoint is idempotent, so retrying is safe.
   */
  async logout(): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiUrl}/auth/logout`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
        },
        cache: 'no-store',
      });
    } catch {
      throw new LogoutFailedError(null);
    }
    if (!res.ok) throw new LogoutFailedError(res.status);

    this.clearLocal();
    try {
      this.channel?.postMessage({ type: 'logout' });
    } catch {
      // Channel may already be closed
    }
  }

  clearWithoutRemote(): void {
    this.clearLocal();
  }

  dispose(): void {
    this.listeners.clear();
    this.logoutListeners.clear();
    try {
      this.channel?.close();
    } catch {
      // Ignore double-close
    }
  }

  private postRefresh(): Promise<Response> {
    return this.fetchImpl(`${this.apiUrl}/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
      },
      cache: 'no-store',
    });
  }

  private applySession(session: AuthSessionResponse): void {
    this.accessToken = session.accessToken;
    this.accessTokenExpiresAtMs = Date.parse(session.accessTokenExpiresAt);
    this.user = session.user;
    for (const listener of this.listeners) listener(this.user);
  }

  private clearLocal(): void {
    this.accessToken = null;
    this.accessTokenExpiresAtMs = 0;
    this.user = null;
    for (const listener of this.listeners) listener(null);
  }
}

let sharedStore: AuthSessionStore | undefined;

export function getAuthSessionStore(): AuthSessionStore {
  sharedStore ??= new AuthSessionStore();
  return sharedStore;
}
