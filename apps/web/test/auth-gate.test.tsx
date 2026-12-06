// Security finding L7 — AuthGate logout flow (U, jsdom + Testing Library).
//
// Spec 21 D4 & §10 order on EVERY attempt: 1. Softphone.unregister() (while the credential is still valid), then
// 2. store.logout() (POST /auth/logout), then 3. /login. If step 2 fails the user stays signed in: no redirect, a
// visible `data-testid="logout-error"` ("Logout did not complete. Retry") and a working `logout-retry` button,
// which unregisters again before retrying (the phone may have re-registered meanwhile).
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const replaceMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: replaceMock, refresh: vi.fn() }),
  usePathname: () => '/phone',
  useSearchParams: () => new URLSearchParams(''),
}));

const user = {
  id: 'u1',
  tenantId: '00000000-0000-4000-8000-00000000d001',
  tenantSlug: 'devtest',
  role: 'AGENT' as const,
  firstName: 'Dev',
  lastName: '1001',
  extension: '1001',
};

const order: string[] = [];
const logoutMock = vi.fn<() => Promise<void>>();
const fakeStore = {
  getUser: () => user,
  subscribe: () => () => undefined,
  onRemoteLogout: () => () => undefined,
  getAccessToken: () => Promise.resolve('tok'),
  logout: () => {
    order.push('store.logout');
    return logoutMock();
  },
  // Real AuthSessionStore.clearWithoutRemote() (session.ts): local clear only, no POST /auth/logout. Called by
  // AuthGate's onSessionRevoked path, which softphone-context reaches when credential fetch returns 401.
  clearWithoutRemote: vi.fn(),
};

vi.mock('../src/lib/auth/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/auth/session')>();
  return { ...actual, getAuthSessionStore: () => fakeStore };
});

// The softphone provider fetches telephony credentials on mount. Without this stub the real fetch reaches whatever
// API answers on localhost:4000; a live API replies 401 to the fake token, which the provider reads as a revoked
// session and redirects to /login (the unhandled-error noise). A status-less failure keeps the session and the
// test hermetic.
vi.mock('../src/lib/sip/credentials', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sip/credentials')>();
  return {
    ...actual,
    fetchTelephonyCredentials: () => Promise.reject(new actual.CredentialError('credentials stubbed in auth-gate test')),
  };
});

const phone = {
  unregister: vi.fn(() => {
    order.push('unregister');
    return Promise.resolve();
  }),
  dispose: vi.fn(() => Promise.resolve()),
};

beforeEach(() => {
  order.length = 0;
  replaceMock.mockReset();
  logoutMock.mockReset();
  phone.unregister.mockClear();
});

afterEach(() => {
  cleanup();
});

async function renderGate() {
  const { AuthGate, useAuth } = await import('../src/components/auth/auth-gate');
  function RegistersPhone() {
    const { setActiveSoftphone } = useAuth();
    useEffect(() => {
      setActiveSoftphone(phone as never);
    }, [setActiveSoftphone]);
    return <p>phone page</p>;
  }
  render(
    <AuthGate>
      <RegistersPhone />
    </AuthGate>,
  );
  await screen.findByText('phone page');
}

describe('L7 AuthGate: a failed logout keeps the user signed in with a Retry', () => {
  it('failure -> no redirect, logout-error + logout-retry shown; retry -> unregister then logout again, then /login', async () => {
    const { LogoutFailedError } = await import('../src/lib/auth/session');
    logoutMock.mockRejectedValueOnce(new LogoutFailedError(503)).mockResolvedValueOnce(undefined);
    await renderGate();
    expect(screen.queryByTestId('logout-error')).toBeNull();

    fireEvent.click(screen.getByTestId('logout'));
    const error = await screen.findByTestId('logout-error');
    expect(error.textContent).toContain('Logout did not complete. Retry');
    expect(error.getAttribute('role')).toBe('alert');
    expect(order).toEqual(['unregister', 'store.logout']);
    expect(phone.unregister).toHaveBeenCalledTimes(1);
    // Still signed in: no navigation at all, and the page is still rendered.
    await new Promise((r) => setTimeout(r, 50));
    expect(replaceMock).not.toHaveBeenCalled();
    expect(screen.getByText('phone page')).toBeTruthy();

    const retry = screen.getByTestId('logout-retry');
    await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(retry);
    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/login'));
    expect(order, 'unregister runs before store.logout on each attempt').toEqual([
      'unregister',
      'store.logout',
      'unregister',
      'store.logout',
    ]);
    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(logoutMock).toHaveBeenCalledTimes(2);
  });

  it('a network failure (status null) behaves the same; two failures in a row keep the error and never redirect', async () => {
    const { LogoutFailedError } = await import('../src/lib/auth/session');
    logoutMock.mockRejectedValue(new LogoutFailedError(null));
    await renderGate();

    fireEvent.click(screen.getByTestId('logout'));
    await screen.findByTestId('logout-error');
    const retry = screen.getByTestId('logout-retry');
    await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(retry);
    await waitFor(() => expect(logoutMock).toHaveBeenCalledTimes(2));
    await screen.findByTestId('logout-error');
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(['unregister', 'store.logout', 'unregister', 'store.logout']);
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('control: a successful first logout unregisters, logs out and goes to /login with no error shown', async () => {
    logoutMock.mockResolvedValueOnce(undefined);
    await renderGate();
    fireEvent.click(screen.getByTestId('logout'));
    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/login'));
    expect(order).toEqual(['unregister', 'store.logout']);
    expect(screen.queryByTestId('logout-error')).toBeNull();
  });
});
