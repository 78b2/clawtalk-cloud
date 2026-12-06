'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AgentStatus,
  type AgentPresenceMessage,
  type AgentPresenceRecord,
  type AuthUser,
  type CallEventMessage,
} from '@azidtalk/shared-types';
import { ApiClient } from '../../lib/api/client';
import type { AuthSessionStore } from '../../lib/auth/session';
import { connectRealtime } from '../../lib/realtime/client';
import { CredentialError, fetchTelephonyCredentials } from '../../lib/sip/credentials';
import { installDevHandle, type DevHandle } from '../../lib/sip/dev-handle';
import { IDLE_SNAPSHOT, Softphone, type PhoneSnapshot } from '../../lib/sip/softphone';

const DEV_TOOLS = process.env.NEXT_PUBLIC_AZID_DEV_TOOLS === '1';

const isSessionEnd = (err: unknown) =>
  err instanceof CredentialError && (err.status === 401 || (err.status === 403 && err.code === 'account_disabled'));

export interface SoftphoneContextValue {
  apiClient: ApiClient;
  snap: PhoneSnapshot;
  phoneUnavailable: boolean;
  realtimeConnected: boolean;
  events: readonly CallEventMessage[];
  autoAnswer: boolean;
  setAutoAnswer: (enabled: boolean) => void;
  myStatus: AgentStatus;
  /** End of my wrap-up (ISO), or null when not in wrap-up. */
  acwUntil: string | null;
  completeAcw: () => Promise<void>;
  /** Increments on every `voicemail.received`. */
  voicemailCount: number;
  setMyStatus: (status: AgentStatus) => Promise<void>;
  teamPresence: readonly AgentPresenceRecord[];
  refreshPresence: () => Promise<void>;
  error: string | null;
  clearError: () => void;
  call: (target: string) => void;
  answer: () => void;
  reject: () => Promise<void>;
  hangup: () => Promise<void>;
  setMuted: (muted: boolean) => void;
  setHeld: (held: boolean) => Promise<void>;
  sendDtmf: (digit: string) => Promise<void>;
  blindTransfer: (target: string) => Promise<void>;
  startConsult: (target: string) => Promise<void>;
  completeWarmTransfer: () => Promise<void>;
  cancelConsult: () => Promise<void>;
}

const SoftphoneContext = createContext<SoftphoneContextValue | null>(null);

export function useSoftphone(): SoftphoneContextValue {
  const ctx = useContext(SoftphoneContext);
  if (!ctx) throw new Error('useSoftphone must be used inside SoftphoneProvider');
  return ctx;
}

export function useOptionalSoftphone(): SoftphoneContextValue | null {
  return useContext(SoftphoneContext);
}

interface SoftphoneProviderProps {
  children: ReactNode;
  store: AuthSessionStore;
  user: AuthUser;
  setActiveSoftphone: (phone: Softphone | null) => void;
  onSessionRevoked: () => void;
}

export function SoftphoneProvider({
  children,
  store,
  user,
  setActiveSoftphone,
  onSessionRevoked,
}: SoftphoneProviderProps) {
  const apiUrl = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000').replace(/\/+$/, '');
  const apiClient = useMemo(() => new ApiClient(apiUrl, store), [apiUrl, store]);

  const [snap, setSnap] = useState<PhoneSnapshot>(IDLE_SNAPSHOT);
  const [phoneUnavailable, setPhoneUnavailable] = useState(false);
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const [events, setEvents] = useState<CallEventMessage[]>([]);
  const [autoAnswer, setAutoAnswer] = useState(false);
  const [myStatus, setMyStatusState] = useState<AgentStatus>(AgentStatus.ONLINE);
  const [acwUntil, setAcwUntil] = useState<string | null>(null);
  const [voicemailCount, setVoicemailCount] = useState(0);
  const [teamPresence, setTeamPresence] = useState<AgentPresenceRecord[]>([]);
  const [error, setError] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement>(null);
  const phoneRef = useRef<Softphone | null>(null);
  const autoAnswerRef = useRef(autoAnswer);
  const onSessionRevokedRef = useRef(onSessionRevoked);

  useEffect(() => {
    autoAnswerRef.current = autoAnswer;
  }, [autoAnswer]);

  useEffect(() => {
    onSessionRevokedRef.current = onSessionRevoked;
  }, [onSessionRevoked]);

  const refreshPresence = useCallback(async () => {
    try {
      const list = await apiClient.listPresence();
      setTeamPresence(list);
      const mine = list.find((r) => r.userId === user.id);
      if (mine && mine.status !== AgentStatus.OFFLINE) {
        setMyStatusState(mine.status);
      }
    } catch {
      // Transient failures handled by callers / realtime reconnect.
    }
  }, [apiClient, user.id]);

  const setMyStatus = useCallback(
    async (status: AgentStatus) => {
      setError(null);
      setMyStatusState(status);
      const res = await apiClient.setMyStatus(status);
      setTeamPresence((prev) =>
        prev.map((row) =>
          row.userId === res.userId ? { ...row, status: res.status, onCall: res.onCall, updatedAt: res.updatedAt } : row,
        ),
      );
    },
    [apiClient],
  );

  useEffect(() => {
    let disposed = false;
    const dev: DevHandle | null = DEV_TOOLS ? installDevHandle(() => phoneRef.current) : null;

    const stopPhone = () => {
      const p = phoneRef.current;
      phoneRef.current = null;
      setActiveSoftphone(null);
      void p?.dispose();
    };

    const socket = connectRealtime({
      apiUrl,
      getToken: () => store.getAccessToken(),
      onConnectionChange: (connected) => {
        if (!disposed) setRealtimeConnected(connected);
      },
      onCallEvent: (ev) => {
        if (!disposed) setEvents((prev) => [...prev, ev]);
      },
      onAgentPresence: (msg: AgentPresenceMessage) => {
        if (disposed) return;
        if (msg.userId === user.id) {
          setMyStatusState(msg.status);
          setAcwUntil(msg.afterCallWorkUntil);
        }
        setTeamPresence((prev) =>
          prev.map((row) =>
            row.userId === msg.userId ? { ...row, status: msg.status, onCall: msg.onCall, updatedAt: msg.updatedAt } : row,
          ),
        );
      },
      onVoicemail: () => {
        if (!disposed) setVoicemailCount((n) => n + 1);
      },
      onSessionRevoked: () => {
        if (disposed) return;
        disposed = true;
        stopPhone();
        socket.close();
        onSessionRevokedRef.current();
      },
    });

    const fetchCreds = async () => {
      const token = await store.getAccessToken();
      if (!token) throw new CredentialError('not signed in', 401);
      const creds = await fetchTelephonyCredentials(apiUrl, token);
      dev?.countCredentialFetch();
      return creds;
    };

    const initTimer = setTimeout(() => {
      void (async () => {
        try {
          const creds = await fetchCreds();
          const audio = audioRef.current;
          if (disposed || !audio) return;

          void apiClient
            .listPresence()
            .then(async (list) => {
              if (disposed) return;
              setTeamPresence(list);
              const mine = list.find((r) => r.userId === user.id);
              if (!mine || mine.status === AgentStatus.OFFLINE) {
                await apiClient.setMyStatus(AgentStatus.ONLINE).catch(() => undefined);
                if (!disposed) setMyStatusState(AgentStatus.ONLINE);
                const updatedList = await apiClient.listPresence().catch(() => list);
                if (!disposed) setTeamPresence(updatedList);
              } else {
                setMyStatusState(mine.status);
                setAcwUntil(mine.afterCallWorkUntil);
              }
            })
            .catch(() => undefined);

          let expires: number | undefined;
          if (DEV_TOOLS) {
            const raw = Number(new URLSearchParams(window.location.search).get('expires'));
            if (Number.isInteger(raw) && raw > 0) expires = raw;
          }

          const phone = new Softphone({
            remoteAudio: audio,
            onChange: (next) => {
              if (disposed) return;
              dev?.sync(next);
              setSnap(next);
            },
            autoAnswer: () => autoAnswerRef.current,
            fetchCredentials: fetchCreds,
          });
          phoneRef.current = phone;
          setActiveSoftphone(phone);
          await phone.register(creds, expires);
        } catch (err) {
          if (disposed) return;
          if (err instanceof CredentialError && err.status === 404) {
            setPhoneUnavailable(true);
            return;
          }
          if (isSessionEnd(err)) {
            onSessionRevokedRef.current();
            return;
          }
          setError(err instanceof Error ? err.message : String(err));
        }
      })();
    }, 0);

    return () => {
      disposed = true;
      clearTimeout(initTimer);
      socket.close();
      stopPhone();
      dev?.remove();
    };
  }, [apiClient, apiUrl, setActiveSoftphone, store, user.id]);

  const runAction = useCallback(async (fn: (phone: Softphone) => Promise<void> | void) => {
    setError(null);
    const p = phoneRef.current;
    if (!p) return;
    try {
      await fn(p);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const value = useMemo<SoftphoneContextValue>(
    () => ({
      apiClient,
      snap,
      phoneUnavailable,
      realtimeConnected,
      events,
      autoAnswer,
      setAutoAnswer,
      myStatus,
      setMyStatus,
      acwUntil,
      completeAcw: () =>
        runAction(async () => {
          await apiClient.completeAcw();
        }),
      voicemailCount,
      teamPresence,
      refreshPresence,
      error,
      clearError: () => setError(null),
      call: (target) => {
        setError(null);
        try {
          phoneRef.current?.call(target);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
      answer: () => phoneRef.current?.answer(),
      reject: () => runAction((p) => p.reject()),
      hangup: () => runAction((p) => p.hangup()),
      setMuted: (muted) => phoneRef.current?.setMuted(muted),
      setHeld: (held) => runAction((p) => p.setHeld(held)),
      sendDtmf: (digit) => runAction((p) => p.sendDtmf(digit)),
      blindTransfer: (target) => runAction((p) => p.blindTransfer(target)),
      startConsult: (target) => runAction((p) => p.startConsult(target)),
      completeWarmTransfer: () => runAction((p) => p.completeWarmTransfer()),
      cancelConsult: () => runAction((p) => p.cancelConsult()),
    }),
    [
      acwUntil,
      apiClient,
      autoAnswer,
      error,
      events,
      myStatus,
      phoneUnavailable,
      realtimeConnected,
      refreshPresence,
      runAction,
      setMyStatus,
      snap,
      teamPresence,
      voicemailCount,
    ],
  );

  return (
    <SoftphoneContext.Provider value={value}>
      {children}
      <audio ref={audioRef} data-testid="remote-audio" autoPlay playsInline className="hidden" />
    </SoftphoneContext.Provider>
  );
}
