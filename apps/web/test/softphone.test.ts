// Spec 21 D28, §10 & §11.1 — Softphone `updateCredentials`, scheduled `refreshAt`, and REGISTER 403 re-fetch once (U).
//
// CONTRACT (QA, Sprint 3) for WP8 (`apps/web/src/lib/sip/softphone.ts`):
// - Promoted from `dev-phone.ts` via `git mv`, exporting `Softphone`.
// - `updateCredentials(creds)` updates `ua.configuration.authorizationUsername` / `authorizationPassword` and iceServers.
// - Schedules credential refresh at `creds.refreshAt` when `fetchCredentials` is provided.
// - REGISTER 403 -> calls `fetchCredentials` once, updates credentials, retries REGISTER; second 403 -> `failed`.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TelephonyCredentialsResponse } from '@azidtalk/shared-types';

const mockState = vi.hoisted(() => ({
  uaInstances: [] as Array<{
    configuration: {
      authorizationUsername?: string;
      authorizationPassword?: string;
      sessionDescriptionHandlerFactoryOptions?: { peerConnectionConfiguration?: RTCConfiguration };
    };
    delegate?: { onConnect?: () => void };
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }>,
  registerHandler: null as
    null | ((opts: { requestDelegate?: { onAccept?: (r: unknown) => void; onReject?: (r: unknown) => void } }) => Promise<unknown>),
  registerCalls: 0,
  unregisterCalls: 0,
}));

vi.mock('sip.js', () => {
  class MockUserAgent {
    configuration: {
      authorizationUsername?: string;
      authorizationPassword?: string;
      sessionDescriptionHandlerFactoryOptions?: { peerConnectionConfiguration?: RTCConfiguration };
    };
    delegate?: { onConnect?: () => void };
    start = vi.fn(() => Promise.resolve(undefined));
    stop = vi.fn(() => Promise.resolve(undefined));
    static makeURI(s: string) {
      return { toString: () => s };
    }
    constructor(opts: Record<string, unknown>) {
      this.configuration = {
        authorizationUsername: opts.authorizationUsername as string,
        authorizationPassword: opts.authorizationPassword as string,
        sessionDescriptionHandlerFactoryOptions: opts.sessionDescriptionHandlerFactoryOptions as {
          peerConnectionConfiguration?: RTCConfiguration;
        },
      };
      this.delegate = opts.delegate as { onConnect?: () => void };
      mockState.uaInstances.push(this);
    }
  }
  class MockRegisterer {
    stateChange = { addListener: vi.fn() };
    register(opts: { requestDelegate?: { onAccept?: (r: unknown) => void; onReject?: (r: unknown) => void } } = {}) {
      mockState.registerCalls++;
      return mockState.registerHandler ? mockState.registerHandler(opts) : Promise.resolve({});
    }
    unregister() {
      mockState.unregisterCalls++;
      return Promise.resolve({});
    }
  }
  return {
    UserAgent: MockUserAgent,
    Registerer: MockRegisterer,
    RegistererState: { Unregistered: 'Unregistered', Registered: 'Registered' },
    SessionState: { Initial: 'Initial', Establishing: 'Establishing', Established: 'Established', Terminated: 'Terminated' },
    Inviter: class {},
    Invitation: class {},
  };
});

function makeCreds(suffix: string, refreshInMs = 60_000): TelephonyCredentialsResponse {
  const now = Date.now();
  return {
    sip: {
      username: `${Math.floor(now / 1000) + 3600}:devtest-1001`,
      password: `sip-pw-${suffix}`,
      uri: 'sip:devtest-1001@azidtalk.local',
      wsServer: 'wss://localhost:7443',
      realm: 'azidtalk.local',
    },
    turn: {
      urls: ['turn:127.0.0.1:3478?transport=udp'],
      username: `${Math.floor(now / 1000) + 43200}:devtest-1001`,
      credential: `turn-cred-${suffix}`,
    },
    ttlSeconds: 3600,
    expiresAt: new Date(now + 3_600_000).toISOString(),
    turnExpiresAt: new Date(now + 43_200_000).toISOString(),
    refreshAt: new Date(now + refreshInMs).toISOString(),
  };
}

describe('3 Softphone (D28, §10)', () => {
  afterEach(() => {
    vi.useRealTimers();
    mockState.uaInstances.length = 0;
    mockState.registerHandler = null;
    mockState.registerCalls = 0;
    mockState.unregisterCalls = 0;
  });

  it('`updateCredentials` mutates UA auth credentials + iceServers; REGISTER 403 re-fetches once and retries, second 403 fails', async () => {
    const { Softphone } = await import('../src/lib/sip/softphone');

    let seq = 0;
    mockState.registerHandler = (opts) => {
      seq++;
      // 1st: 200 OK; 2nd (re-REGISTER on reconnect): 403 -> re-fetch -> 3rd: 200 OK; 4th & 5th: 403 -> 403 -> failed.
      if (seq === 1 || seq === 3) opts.requestDelegate?.onAccept?.({ message: { statusCode: 200 } });
      else opts.requestDelegate?.onReject?.({ message: { statusCode: 403 } });
      return Promise.resolve({});
    };

    const creds1 = makeCreds('1');
    const creds2 = makeCreds('2');
    const creds3 = makeCreds('3');
    const fetchCredentials = vi
      .fn<() => Promise<TelephonyCredentialsResponse>>()
      .mockResolvedValueOnce(creds2)
      .mockResolvedValueOnce(creds3);

    let lastSnap: { status: string; registration: string; lastRegisterStatusCode?: number } | undefined;
    const phone = new Softphone({
      remoteAudio: {} as HTMLAudioElement,
      onChange: (s) => (lastSnap = s),
      autoAnswer: () => false,
      fetchCredentials,
    });

    await phone.register(creds1);
    expect(lastSnap?.status).toBe('registered');
    const ua = mockState.uaInstances[0]!;

    // Direct updateCredentials mutates UA configuration without recreating UA.
    const credsDirect = makeCreds('direct');
    phone.updateCredentials(credsDirect);
    expect(mockState.uaInstances).toHaveLength(1);
    expect(ua.configuration.authorizationUsername).toBe(credsDirect.sip.username);
    expect(ua.configuration.authorizationPassword).toBe('sip-pw-direct');
    expect(ua.configuration.sessionDescriptionHandlerFactoryOptions?.peerConnectionConfiguration?.iceServers?.[0]).toMatchObject({
      credential: 'turn-cred-direct',
    });

    // Simulate a re-REGISTER 403 (seq=2) -> re-fetches creds2 once -> retries REGISTER (seq=3) -> 200 OK.
    ua.delegate?.onConnect?.();
    await vi.waitFor(() => expect(seq).toBe(3));
    expect(fetchCredentials).toHaveBeenCalledTimes(1);
    expect(ua.configuration.authorizationPassword).toBe('sip-pw-2');
    expect(lastSnap?.status).toBe('registered');

    // Now a 403 (seq=4) -> re-fetches creds3 -> retry gets 403 (seq=5) -> must stop and go `failed` (no infinite loop).
    ua.delegate?.onConnect?.();
    await vi.waitFor(() => expect(lastSnap?.registration).toBe('failed'));
    expect(seq).toBe(5);
    expect(fetchCredentials).toHaveBeenCalledTimes(2);
    expect(lastSnap?.status).toBe('failed');

    await phone.dispose();
  });

  it('schedules credential refresh at `refreshAt` and updates UA credentials proactively', async () => {
    vi.useFakeTimers();
    const { Softphone } = await import('../src/lib/sip/softphone');
    mockState.registerHandler = (opts) => {
      opts.requestDelegate?.onAccept?.({ message: { statusCode: 200 } });
      return Promise.resolve({});
    };

    const creds1 = makeCreds('initial', 10_000);
    const creds2 = makeCreds('refreshed', 60_000);
    const fetchCredentials = vi.fn<() => Promise<TelephonyCredentialsResponse>>().mockResolvedValueOnce(creds2);

    const phone = new Softphone({
      remoteAudio: {} as HTMLAudioElement,
      onChange: () => undefined,
      autoAnswer: () => false,
      fetchCredentials,
    });

    await phone.register(creds1);
    const ua = mockState.uaInstances[0]!;
    expect(ua.configuration.authorizationPassword).toBe('sip-pw-initial');

    await vi.advanceTimersByTimeAsync(10_500);
    expect(fetchCredentials).toHaveBeenCalledTimes(1);
    expect(ua.configuration.authorizationPassword).toBe('sip-pw-refreshed');

    await phone.dispose();
  });
});
