'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Image from 'next/image';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import type { AuthUser } from '@azidtalk/shared-types';
import { getAuthSessionStore, type AuthSessionStore } from '../../lib/auth/session';
import type { Softphone } from '../../lib/sip/softphone';
import { AppShell } from '../shell/app-shell';
import { SoftphoneProvider } from '../softphone/softphone-context';
import { Button } from '../ui/button';

interface AuthContextValue {
  store: AuthSessionStore;
  user: AuthUser;
  setActiveSoftphone: (phone: Softphone | null) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthGate');
  return ctx;
}

/**
 * Wraps authenticated routes in `(app)/`: checks or silently refreshes on mount, redirects to `/login?next=...`
 * when unauthenticated or remotely logged out, and coordinates bounded SIP unregister before `POST /auth/logout`.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const store = useMemo(() => getAuthSessionStore(), []);

  const [user, setUser] = useState<AuthUser | null>(() => store.getUser());
  const [checked, setChecked] = useState<boolean>(() => store.getUser() !== null);
  const phoneRef = useRef<Softphone | null>(null);

  const setActiveSoftphone = useCallback((phone: Softphone | null) => {
    phoneRef.current = phone;
  }, []);

  const buildNextUrl = useCallback(() => {
    const query = searchParams.toString();
    const current = query ? `${pathname}?${query}` : pathname;
    return `/login?next=${encodeURIComponent(current)}`;
  }, [pathname, searchParams]);

  useEffect(() => {
    const unsubUser = store.subscribe((nextUser) => setUser(nextUser));
    const unsubRemote = store.onRemoteLogout(() => {
      void phoneRef.current?.dispose();
      phoneRef.current = null;
      router.replace('/login');
    });

    let cancelled = false;
    void (async () => {
      const token = await store.getAccessToken();
      if (cancelled) return;
      if (!token) {
        router.replace(buildNextUrl());
        return;
      }
      setUser(store.getUser());
      setChecked(true);
    })();

    return () => {
      cancelled = true;
      unsubUser();
      unsubRemote();
    };
  }, [buildNextUrl, router, store]);

  // Logout order (spec 21 D4, §10): 1. Softphone.unregister() awaits the REGISTER Expires:0 final response (bounded),
  // while the credential is still valid; 2. POST /auth/logout revokes the Session and the SIP credential;
  // 3. /login. Reversing 1 and 2 leaves a binding that Kamailio would refuse to remove (F5 403) for up to 300 s.
  // If step 2 fails the user stays signed in with a visible error and a Retry (L7): the HttpOnly refresh cookie is
  // still set, and going to /login anyway would let the next visitor on a shared PC be silently signed back in.
  const loggingOut = useRef(false);
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const handleLogout = useCallback(() => {
    if (loggingOut.current) return;
    loggingOut.current = true;
    setLogoutPending(true);
    setLogoutFailed(false);
    void (async () => {
      try {
        const phone = phoneRef.current;
        phoneRef.current = null;
        if (phone) await phone.unregister(3_000).catch(() => undefined);
        try {
          await store.logout();
        } catch {
          // Still signed in: hand the phone back so a Retry unregisters again first (it may have re-registered).
          if (phone && phoneRef.current === null) phoneRef.current = phone;
          setLogoutFailed(true);
          return;
        }
        router.replace('/login');
      } finally {
        loggingOut.current = false;
        setLogoutPending(false);
      }
    })();
  }, [router, store]);

  const value = useMemo<AuthContextValue | null>(
    () => (user ? { store, user, setActiveSoftphone } : null),
    [setActiveSoftphone, store, user],
  );

  if (!checked || !user) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-background text-sm text-muted-foreground">
        <span className="inline-flex items-center justify-center rounded-2xl bg-slate-950 p-3 shadow-lg">
          <Image src="/brand/clawtalk-logo.svg" alt="ClawTalk Cloud" width={56} height={56} unoptimized className="size-14 object-contain" />
        </span>
        <span>Checking session...</span>
      </div>
    );
  }

  return (
    <AuthContext.Provider value={value}>
      <SoftphoneProvider
        store={store}
        user={user}
        setActiveSoftphone={setActiveSoftphone}
        onSessionRevoked={() => {
          store.clearWithoutRemote();
          router.replace('/login');
        }}
      >
        <AppShell currentPath={pathname} user={user} onLogout={handleLogout}>
          {logoutFailed && (
            <div
              role="alert"
              data-testid="logout-error"
              className="mb-4 flex items-center justify-between gap-3 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm font-medium text-destructive"
            >
              <span>Logout did not complete. Retry</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="logout-retry"
                disabled={logoutPending}
                onClick={handleLogout}
              >
                Retry
              </Button>
            </div>
          )}
          {children}
        </AppShell>
      </SoftphoneProvider>
    </AuthContext.Provider>
  );
}
