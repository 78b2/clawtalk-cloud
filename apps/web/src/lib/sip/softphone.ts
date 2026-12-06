// WebRTC Softphone (spec 20 §9, spec 21 D28, §10 and §17). A deep module over sip.js 0.21.2.
//
// Interface: register / updateCredentials / unregister / call / answer / hangup / setMuted / reinvite / getStats /
// dispose, plus one immutable snapshot pushed through `onChange`. UserAgent, Registerer, Inviter, Invitation, the
// media-stream factory and the credential refresh timer stay inside.
//
// State machine. The snapshot holds three orthogonal parts, and `status` is derived from them:
//   connection    disconnected -> connecting -> connected <-> reconnecting   (WSS; sip.js reconnects)
//   registration  unregistered -> registering -> registered                  (REGISTER 2xx)
//                   registered -> registering   (WSS dropped, or a 403 that triggers one credential re-fetch)
//                   registering -> failed       (second 403, any other final rejection, or the re-fetch failed)
//   call          none -> calling -> established -> terminated -> none (after 1.5 s), or calling -> failed
//   micState      live | muted | unavailable | denied   (deriveMicState, §17; a mic failure never fails the call)
import {
  Invitation,
  Inviter,
  Registerer,
  RegistererState,
  SessionState,
  UserAgent,
  type Core,
  type RegistererRegisterOptions,
  type Session,
  type UserAgentOptions,
} from 'sip.js';
// The web platform's SDH factory, imported from its own module: same files as the `Web` namespace of 'sip.js'.
import {
  defaultSessionDescriptionHandlerFactory,
  type MediaStreamFactory,
  type SessionDescriptionHandler,
} from 'sip.js/lib/platform/web/session-description-handler/index.js';
import type { TelephonyCredentialsResponse } from '@azidtalk/shared-types';
import { AudioFeedback } from './audio-feedback';
import { deriveMicState, type MicState } from './mic-state';

export type PhoneStatus = 'idle' | 'registered' | 'calling' | 'established' | 'terminated' | 'failed';
export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
export type RegistrationState = 'unregistered' | 'registering' | 'registered' | 'failed';
export type CallState = 'none' | 'calling' | 'established' | 'terminated' | 'failed';
export type TransferState = 'idle' | 'consulting' | 'transferring';

export interface PhoneSnapshot {
  status: PhoneStatus;
  connection: ConnectionState;
  registration: RegistrationState;
  call: CallState;
  incoming: boolean;
  muted: boolean;
  held: boolean;
  remoteUri: string | null;
  remoteDisplayName: string | null;
  callStartedAt: number | null;
  transferState: TransferState;
  consultTarget: string | null;
  consultCall: CallState;
  dtmfLog: string;
  micState: MicState;
  registrations: number;
  lastRegisterStatusCode?: number;
  registerStatusCodes: number[];
  sipUsername: string | null;
  lastCallStatusCode?: number;
  invitesReceived: number;
  error?: string;
}

export const IDLE_SNAPSHOT: PhoneSnapshot = {
  status: 'idle',
  connection: 'disconnected',
  registration: 'unregistered',
  call: 'none',
  incoming: false,
  muted: false,
  held: false,
  remoteUri: null,
  remoteDisplayName: null,
  callStartedAt: null,
  transferState: 'idle',
  consultTarget: null,
  consultCall: 'none',
  dtmfLog: '',
  micState: 'live',
  registrations: 0,
  registerStatusCodes: [],
  sipUsername: null,
  invitesReceived: 0,
};

export interface PhoneStats {
  packetsReceived: number;
  packetsSent: number;
  totalAudioEnergy: number;
  codec: string;
  clockRate: number;
  localCandidateType: string;
  remoteCandidateType: string;
  relayProtocol?: string;
  micState: MicState;
}

export interface SoftphoneOptions {
  remoteAudio: HTMLAudioElement;
  onChange: (snapshot: PhoneSnapshot) => void;
  autoAnswer: () => boolean;
  /** Fetches fresh short-lived credentials. Enables the refresh at `refreshAt` and the one-shot re-fetch on 403. */
  fetchCredentials?: () => Promise<TelephonyCredentialsResponse>;
}

const RECONNECT_ATTEMPTS = 30;
const RECONNECT_DELAY_SECONDS = 2;
const REFRESH_RETRY_MS = 15_000;
const TERMINATED_RESET_MS = 1_500;
const AUDIO_ONLY = { constraints: { audio: true, video: false } };

type Snapshot = Omit<PhoneSnapshot, 'status' | 'micState'>;

function deriveStatus(reg: RegistrationState, call: CallState): PhoneStatus {
  if (call === 'calling' || call === 'established') return call;
  if (reg === 'failed') return 'failed';
  if (call === 'terminated' || call === 'failed') return call;
  return reg === 'registered' ? 'registered' : 'idle';
}

function iceServers(creds: TelephonyCredentialsResponse): RTCIceServer[] {
  return [{ urls: [...creds.turn.urls], username: creds.turn.username, credential: creds.turn.credential }];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Registerer that reports every final REGISTER response (after sip.js's own digest round). */
class TrackedRegisterer extends Registerer {
  onFinalResponse: (code: number, accepted: boolean) => void = () => undefined;

  override register(options: RegistererRegisterOptions = {}): Promise<Core.OutgoingRegisterRequest> {
    const d = options.requestDelegate ?? {};
    return super.register({
      ...options,
      requestDelegate: {
        ...d,
        onAccept: (r: Core.IncomingResponse) => {
          this.onFinalResponse(r.message.statusCode ?? 200, true);
          d.onAccept?.(r);
        },
        onReject: (r: Core.IncomingResponse) => {
          this.onFinalResponse(r.message.statusCode ?? 0, false);
          d.onReject?.(r);
        },
      },
    });
  }
}

export class Softphone {
  private ua?: UserAgent;
  private registerer?: TrackedRegisterer;
  private session?: Session;
  private consultSession?: Session;
  private creds?: TelephonyCredentialsResponse;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private terminatedResetTimer?: ReturnType<typeof setTimeout>;
  private retried403 = false;
  private wantRegistered = false;
  private initialRegisterSent = false;
  private localHangup = false;
  /** What the last getUserMedia attempt rejected with (null on success). Drives `micState` (§17). */
  private micError: unknown = null;
  private readonly feedback = new AudioFeedback();
  private s: Snapshot = { ...IDLE_SNAPSHOT };

  constructor(private readonly opts: SoftphoneOptions) {}

  get snapshot(): PhoneSnapshot {
    return {
      ...this.s,
      registerStatusCodes: [...this.s.registerStatusCodes],
      status: deriveStatus(this.s.registration, this.s.call),
      micState: deriveMicState({ error: this.micError, muted: this.s.muted }),
    };
  }

  /** Connects over WSS and registers. Resolves once the first REGISTER is sent; progress arrives via `onChange`. */
  async register(creds: TelephonyCredentialsResponse, expires?: number): Promise<void> {
    await this.dispose();
    this.creds = creds;
    this.retried403 = false;
    this.wantRegistered = true;
    this.initialRegisterSent = false;
    this.update({ registration: 'registering', connection: 'connecting', sipUsername: creds.sip.username, error: undefined });
    void this.probeMicrophone();

    const uri = UserAgent.makeURI(creds.sip.uri);
    if (!uri) throw new Error(`invalid SIP URI from the credentials endpoint: ${creds.sip.uri}`);
    const options: UserAgentOptions = {
      uri,
      transportOptions: { server: creds.sip.wsServer },
      authorizationUsername: creds.sip.username,
      authorizationPassword: creds.sip.password,
      contactParams: { transport: 'ws' },
      sessionDescriptionHandlerFactory: defaultSessionDescriptionHandlerFactory(this.mediaStreamFactory),
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: {
          iceServers: iceServers(creds),
          iceTransportPolicy: 'relay',
          bundlePolicy: 'max-bundle',
          rtcpMuxPolicy: 'require',
        } satisfies RTCConfiguration,
      },
      reconnectionAttempts: RECONNECT_ATTEMPTS,
      reconnectionDelay: RECONNECT_DELAY_SECONDS,
      logLevel: 'warn',
      delegate: {
        onConnect: () => {
          this.update({ connection: 'connected', error: undefined });
          // A reconnect (Kamailio restart, WSS drop) re-registers with the current credentials. The first connect
          // is handled by `register()` itself after `start()`.
          if (this.wantRegistered && this.initialRegisterSent) this.sendRegister();
        },
        onDisconnect: (error) => {
          if (!error) {
            this.update({ connection: 'disconnected' });
            return;
          }
          this.update({
            connection: 'reconnecting',
            registration: this.wantRegistered && this.s.registration === 'registered' ? 'registering' : this.s.registration,
            error: `Connection to the SIP server dropped (${error.message}). Reconnecting.`,
          });
        },
        onInvite: (invitation) => this.onInvite(invitation),
      },
    };
    const ua = new UserAgent(options);
    this.ua = ua;

    const registerer = new TrackedRegisterer(ua, expires ? { expires } : {});
    registerer.onFinalResponse = (code, accepted) => this.onRegisterResponse(ua, code, accepted);
    registerer.stateChange.addListener((st) => {
      if (st !== RegistererState.Unregistered) return;
      // sip.js flips to Unregistered just before it reports a rejection; let `onRegisterResponse` decide first.
      queueMicrotask(() => {
        if (this.ua === ua && this.wantRegistered && this.s.registration === 'registered') {
          this.update({ registration: 'failed', error: 'Registration lost.' });
        }
      });
    });
    this.registerer = registerer;
    this.scheduleRefresh(creds);

    try {
      await ua.start();
    } catch (err) {
      this.update({ connection: 'disconnected', registration: 'failed', error: `SIP server unreachable: ${(err as Error).message}` });
      return;
    }
    this.update({ connection: 'connected' });
    this.initialRegisterSent = true;
    this.sendRegister();
  }

  /** Swaps in new credentials without touching an active call: the next digest challenge uses them (S8). */
  updateCredentials(creds: TelephonyCredentialsResponse): void {
    this.creds = creds;
    const ua = this.ua;
    if (ua) {
      const cfg = ua.configuration as unknown as {
        authorizationUsername?: string;
        authorizationPassword?: string;
        sessionDescriptionHandlerFactoryOptions?: { peerConnectionConfiguration?: RTCConfiguration };
      };
      cfg.authorizationUsername = creds.sip.username;
      cfg.authorizationPassword = creds.sip.password;
      const pc = cfg.sessionDescriptionHandlerFactoryOptions?.peerConnectionConfiguration;
      if (pc) pc.iceServers = iceServers(creds);
    }
    // sip.js reuses one REGISTER message and keeps the last Authorization on it. Drop it, so the next re-REGISTER
    // is challenged and answered with the new credential instead of replaying the old (possibly revoked) one.
    const req = (this.registerer as unknown as { request?: { headers?: Record<string, unknown> } } | undefined)?.request;
    if (req?.headers) {
      delete req.headers['Authorization'];
      delete req.headers['Proxy-Authorization'];
    }
    this.update({ sipUsername: creds.sip.username });
    this.scheduleRefresh(creds);
  }

  call(target: string): void {
    if (!this.ua || !this.creds) throw new Error('register first');
    if (this.session) throw new Error('a call is already active');
    if (!/^[0-9]{3,6}$/.test(target)) throw new Error(`invalid target: ${target}`);
    const uri = UserAgent.makeURI(`sip:${target}@${this.creds.sip.realm}`);
    if (!uri) throw new Error(`invalid target: ${target}`);
    const inviter = new Inviter(this.ua, uri, { sessionDescriptionHandlerOptions: AUDIO_ONLY });
    this.track(inviter, false);
    this.update({ lastCallStatusCode: undefined });
    inviter
      .invite({
        requestDelegate: {
          onAccept: () => this.update({ lastCallStatusCode: undefined }),
          onReject: (r) =>
            this.update({
              lastCallStatusCode: r.message.statusCode,
              error: `Call rejected: ${r.message.statusCode ?? '?'} ${r.message.reasonPhrase ?? ''}`.trim(),
            }),
        },
      })
      .catch((err: Error) => this.callError(err));
  }

  answer(): void {
    this.feedback.stopRingtone();
    const s = this.session;
    if (!(s instanceof Invitation) || s.state !== SessionState.Initial) return;
    s.accept({ sessionDescriptionHandlerOptions: AUDIO_ONLY }).catch((err: Error) => this.callError(err));
  }

  async reject(): Promise<void> {
    this.feedback.stopRingtone();
    const s = this.session;
    if (!(s instanceof Invitation)) return;
    if (s.state === SessionState.Initial || s.state === SessionState.Establishing) {
      this.localHangup = true;
      await s.reject({ statusCode: 486 }).catch(() => undefined);
    }
  }

  async hangup(): Promise<void> {
    this.feedback.stopRingtone();
    const consult = this.consultSession;
    if (consult) {
      this.consultSession = undefined;
      if (consult.state === SessionState.Established) await consult.bye().catch(() => undefined);
      else if (consult instanceof Inviter && (consult.state === SessionState.Initial || consult.state === SessionState.Establishing)) {
        await consult.cancel().catch(() => undefined);
      }
      this.update({ transferState: 'idle', consultTarget: null, consultCall: 'none' });
    }
    const s = this.session;
    if (!s) return;
    this.localHangup = true;
    try {
      if (s.state === SessionState.Established) await s.bye();
      else if (s instanceof Inviter && (s.state === SessionState.Initial || s.state === SessionState.Establishing)) await s.cancel();
      else if (s instanceof Invitation && (s.state === SessionState.Initial || s.state === SessionState.Establishing)) await s.reject();
    } catch (err) {
      if (s.state === SessionState.Established) await s.bye().catch(() => undefined);
      this.update({ error: `Hang up failed: ${(err as Error).message}` });
    }
  }

  setMuted(muted: boolean): void {
    this.update({ muted });
    this.applyMute();
  }

  async setHeld(held: boolean): Promise<void> {
    const s = this.session;
    if (!s || s.state !== SessionState.Established) throw new Error('no established call');
    if (this.s.held === held) return;
    await new Promise<void>((resolve, reject) => {
      s.invite({
        sessionDescriptionHandlerOptions: { hold: held } as Record<string, unknown>,
        requestDelegate: {
          onAccept: () => resolve(),
          onReject: (r) => reject(new Error(`Hold re-INVITE rejected: ${r.message.statusCode ?? '?'}`)),
        },
      }).catch(reject);
    });
    this.update({ held });
    if (!held && !this.consultSession) this.attachRemoteAudio(s);
    this.applyMute(s);
  }

  async sendDtmf(digit: string): Promise<void> {
    const normalized = digit.trim().toUpperCase();
    if (!/^[0-9*#A-D]$/.test(normalized)) throw new Error(`invalid DTMF digit: ${digit}`);
    const s = this.consultSession?.state === SessionState.Established ? this.consultSession : this.session;
    if (!s || s.state !== SessionState.Established) throw new Error('no established call');
    this.feedback.playDtmf(normalized);

    const pc = (s.sessionDescriptionHandler as SessionDescriptionHandler | undefined)?.peerConnection;
    const dtmfSender = pc?.getSenders().find((sender) => sender.track?.kind === 'audio')?.dtmf;
    if (dtmfSender && dtmfSender.canInsertDTMF) {
      dtmfSender.insertDTMF(normalized, 160, 70);
    } else {
      await s.info({
        requestOptions: {
          body: {
            contentDisposition: 'render',
            contentType: 'application/dtmf-relay',
            content: `Signal=${normalized}\r\nDuration=160\r\n`,
          },
        },
      });
    }
    this.update({ dtmfLog: `${this.s.dtmfLog}${normalized}` });
  }

  async blindTransfer(target: string): Promise<void> {
    if (!this.ua || !this.creds) throw new Error('register first');
    const s = this.session;
    if (!s || s.state !== SessionState.Established) throw new Error('no established call');
    const clean = target.trim();
    if (!/^[0-9]{3,6}$/.test(clean)) throw new Error(`invalid transfer target: ${target}`);
    const uri = UserAgent.makeURI(`sip:${clean}@${this.creds.sip.realm}`);
    if (!uri) throw new Error(`invalid transfer target: ${target}`);
    this.update({ transferState: 'transferring', error: undefined });
    try {
      await new Promise<void>((resolve, reject) => {
        s.refer(uri, {
          requestDelegate: {
            onAccept: () => resolve(),
            onReject: (r) => reject(new Error(`Transfer rejected: ${r.message.statusCode ?? '?'}`)),
          },
        }).catch(reject);
      });
    } catch (err) {
      this.update({ transferState: 'idle', error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  async startConsult(target: string): Promise<void> {
    if (!this.ua || !this.creds) throw new Error('register first');
    const primary = this.session;
    if (!primary || primary.state !== SessionState.Established) throw new Error('no established call');
    if (this.consultSession) throw new Error('consult call already active');
    const clean = target.trim();
    if (!/^[0-9]{3,6}$/.test(clean)) throw new Error(`invalid consult target: ${target}`);
    const uri = UserAgent.makeURI(`sip:${clean}@${this.creds.sip.realm}`);
    if (!uri) throw new Error(`invalid consult target: ${target}`);

    if (!this.s.held) await this.setHeld(true);
    const consult = new Inviter(this.ua, uri, { sessionDescriptionHandlerOptions: AUDIO_ONLY });
    this.consultSession = consult;
    this.update({ transferState: 'consulting', consultTarget: clean, consultCall: 'calling', error: undefined });

    consult.stateChange.addListener((st) => {
      if (this.consultSession !== consult) return;
      if (st === SessionState.Established) {
        this.attachRemoteAudio(consult);
        this.applyMute(consult);
        this.update({ consultCall: 'established' });
      } else if (st === SessionState.Terminated) {
        this.consultSession = undefined;
        this.update({ consultCall: 'none', consultTarget: null, transferState: 'idle' });
        if (this.session && this.session.state === SessionState.Established) {
          this.attachRemoteAudio(this.session);
        }
      }
    });

    await consult
      .invite({
        requestDelegate: {
          onReject: (r) =>
            this.update({
              error: `Consult rejected: ${r.message.statusCode ?? '?'} ${r.message.reasonPhrase ?? ''}`.trim(),
            }),
        },
      })
      .catch((err: Error) => {
        this.consultSession = undefined;
        this.update({ transferState: 'idle', consultTarget: null, consultCall: 'failed', error: err.message });
      });
  }

  async completeWarmTransfer(): Promise<void> {
    const primary = this.session;
    const consult = this.consultSession;
    if (!primary || primary.state !== SessionState.Established) throw new Error('no primary call');
    if (!consult || consult.state !== SessionState.Established) throw new Error('consult call is not established');
    this.update({ transferState: 'transferring', error: undefined });
    await new Promise<void>((resolve, reject) => {
      primary
        .refer(consult, {
          requestDelegate: {
            onAccept: () => resolve(),
            onReject: (r) => reject(new Error(`Attended transfer rejected: ${r.message.statusCode ?? '?'}`)),
          },
        })
        .catch(reject);
    });
    this.consultSession = undefined;
    this.update({ transferState: 'idle', consultTarget: null, consultCall: 'none' });
  }

  async cancelConsult(): Promise<void> {
    const consult = this.consultSession;
    this.consultSession = undefined;
    if (consult) {
      if (consult.state === SessionState.Established) await consult.bye().catch(() => undefined);
      else if (consult instanceof Inviter && (consult.state === SessionState.Initial || consult.state === SessionState.Establishing)) {
        await consult.cancel().catch(() => undefined);
      }
    }
    this.update({ transferState: 'idle', consultTarget: null, consultCall: 'none' });
    if (this.session && this.session.state === SessionState.Established) {
      if (this.s.held) await this.setHeld(false).catch(() => undefined);
      this.attachRemoteAudio(this.session);
    }
  }

  async reinvite(): Promise<void> {
    const s = this.session;
    if (!s || s.state !== SessionState.Established) throw new Error('no established call');
    await new Promise<void>((resolve, reject) => {
      s.invite({
        requestDelegate: { onAccept: () => resolve(), onReject: (r) => reject(new Error(`re-INVITE rejected: ${r.message.statusCode ?? '?'}`)) },
      }).catch(reject);
    });
    this.attachRemoteAudio();
    this.applyMute();
  }

  async getStats(): Promise<PhoneStats> {
    const pc = this.peerConnection();
    if (!pc) throw new Error('no active call');
    return { ...summariseStats(await pc.getStats()), micState: this.snapshot.micState };
  }

  /**
   * Logout step one (spec 21 D4, §10): ends any call, sends REGISTER `Expires: 0` and waits for its final response
   * (including the digest round), bounded by `timeoutMs`, then stops the UA. Never throws.
   */
  async unregister(timeoutMs = 3_000): Promise<void> {
    this.feedback.stopRingtone();
    const deadline = Date.now() + timeoutMs;
    this.wantRegistered = false;
    this.clearRefresh();
    if (this.session) await Promise.race([this.hangup(), sleep(1_000)]);
    const reg = this.registerer;
    if (reg && this.ua && (this.s.registration === 'registered' || this.s.registration === 'registering')) {
      await this.sendUnregister(reg, deadline);
    }
    await this.dispose();
  }

  /** Stops the UA at once, without de-registering (a revoked session, a page unmount). */
  async dispose(): Promise<void> {
    this.feedback.dispose();
    this.wantRegistered = false;
    this.clearTerminatedReset();
    this.clearRefresh();
    const ua = this.ua;
    this.ua = undefined;
    this.registerer = undefined;
    this.session = undefined;
    this.consultSession = undefined;
    if (!ua) return;
    await ua.stop().catch(() => undefined);
    this.update({
      connection: 'disconnected',
      registration: 'unregistered',
      call: 'none',
      incoming: false,
      held: false,
      remoteUri: null,
      remoteDisplayName: null,
      callStartedAt: null,
      transferState: 'idle',
      consultTarget: null,
      consultCall: 'none',
      dtmfLog: '',
    });
  }

  // ---------- registration ----------

  private onRegisterResponse(ua: UserAgent, code: number, accepted: boolean): void {
    if (this.ua !== ua) return;
    const registerStatusCodes = [...this.s.registerStatusCodes, code];
    if (accepted) {
      this.retried403 = false;
      this.update({
        registrations: this.s.registrations + 1,
        lastRegisterStatusCode: code,
        registerStatusCodes,
        registration: 'registered',
        error: undefined,
      });
      return;
    }
    if (!this.wantRegistered) {
      this.update({ lastRegisterStatusCode: code, registerStatusCodes });
      return;
    }

    // F5 (spec 21 D1, D6): a 403 means the credential was revoked. Re-fetch once and retry; a second 403 is final.
    const fetchCredentials = this.opts.fetchCredentials;
    if (code === 403 && !this.retried403 && fetchCredentials) {
      this.retried403 = true;
      this.update({ registration: 'registering', lastRegisterStatusCode: code, registerStatusCodes, error: 'Credentials refused. Fetching new ones.' });
      fetchCredentials()
        .then((fresh) => {
          if (!this.wantRegistered || this.ua !== ua) return;
          this.updateCredentials(fresh);
          this.sendRegister();
        })
        .catch((err: unknown) => {
          if (this.ua !== ua) return;
          this.wantRegistered = false;
          this.update({ registration: 'failed', error: `Could not fetch new credentials: ${err instanceof Error ? err.message : String(err)}` });
        });
      return;
    }

    this.wantRegistered = false;
    this.update({ lastRegisterStatusCode: code, registerStatusCodes, registration: 'failed', error: `Registration rejected: ${code}` });
  }

  private sendRegister(): void {
    if (!this.registerer) return;
    this.update({ registration: this.s.registration === 'registered' ? 'registered' : 'registering' });
    this.registerer.register().catch((err: Error) => {
      if (err.name === 'RequestPendingError') return;
      this.update({ registration: 'failed', error: `REGISTER failed: ${err.message}` });
    });
  }

  private async sendUnregister(reg: TrackedRegisterer, deadline: number): Promise<void> {
    while (Date.now() < deadline) {
      let done!: () => void;
      const finalResponse = new Promise<void>((resolve) => (done = resolve));
      try {
        await reg.unregister({ requestDelegate: { onAccept: () => done(), onReject: () => done(), onRedirect: () => done() } });
      } catch (err) {
        // A re-REGISTER is still waiting for its final response: RFC 3261 forbids a second one until it has one.
        if ((err as Error).name === 'RequestPendingError') {
          await sleep(100);
          continue;
        }
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([finalResponse, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, deadline - Date.now()))))]);
      clearTimeout(timer);
      return;
    }
  }

  /** Refreshes credentials at the issuer's `refreshAt` (80 % of the SIP TTL, D5), retrying every 15 s on failure. */
  private scheduleRefresh(creds: TelephonyCredentialsResponse): void {
    this.clearRefresh();
    const fetchCredentials = this.opts.fetchCredentials;
    if (!fetchCredentials) return;
    const refreshAtMs = Date.parse(creds.refreshAt);
    if (!Number.isFinite(refreshAtMs)) return;
    const run = () => {
      this.refreshTimer = undefined;
      if (!this.wantRegistered) return;
      fetchCredentials()
        .then((fresh) => {
          if (this.wantRegistered) this.updateCredentials(fresh);
        })
        .catch((err: unknown) => {
          if (!this.wantRegistered) return;
          this.update({ error: `Credential refresh failed (${err instanceof Error ? err.message : String(err)}). Retrying.` });
          this.refreshTimer = setTimeout(run, REFRESH_RETRY_MS);
        });
    };
    this.refreshTimer = setTimeout(run, Math.max(0, refreshAtMs - Date.now()));
  }

  private clearRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  // ---------- microphone (§17) ----------

  /**
   * getUserMedia for every new call. On failure the call goes on receive-only: an outgoing offer gets a recvonly audio
   * transceiver (a=recvonly), and an answer to a remote offer is recvonly by itself because no track is attached.
   */
  private readonly mediaStreamFactory: MediaStreamFactory = async (constraints, sdh: SessionDescriptionHandler) => {
    if (!constraints.audio && !constraints.video) return new MediaStream();
    try {
      if (!navigator.mediaDevices) throw new Error('media devices are not available in an insecure context');
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.setMicError(null);
      return stream;
    } catch (err) {
      this.setMicError(err);
      const pc = sdh.peerConnection;
      const isOffer = !this.s.incoming || Boolean(this.consultSession);
      if (pc && isOffer && !pc.getTransceivers().some((t) => t.receiver.track.kind === 'audio')) {
        pc.addTransceiver('audio', { direction: 'recvonly' });
      }
      return new MediaStream();
    }
  };

  /** Before any call: a machine without an input device shows `unavailable` at once. No permission prompt. */
  private async probeMicrophone(): Promise<void> {
    try {
      const devices = await navigator.mediaDevices?.enumerateDevices?.();
      if (devices && !devices.some((d) => d.kind === 'audioinput') && this.micError === null) {
        this.setMicError({ name: 'NotFoundError' });
      }
    } catch {
      // Unknown until the first call tries getUserMedia.
    }
  }

  private setMicError(err: unknown): void {
    this.micError = err;
    this.update({});
  }

  // ---------- calls ----------

  private onInvite(invitation: Invitation): void {
    this.update({ invitesReceived: this.s.invitesReceived + 1 });
    if (this.session) {
      void invitation.reject({ statusCode: 486 }).catch(() => undefined);
      return;
    }
    this.track(invitation, true);
    if (this.opts.autoAnswer()) {
      this.answer();
    } else {
      this.feedback.startRingtone();
    }
  }

  private track(session: Session, incoming: boolean): void {
    this.clearTerminatedReset();
    this.session = session;
    this.localHangup = false;
    let established = false;
    const remoteUser = session.remoteIdentity?.uri?.user ?? null;
    const remoteDisplayName = session.remoteIdentity?.displayName || remoteUser;
    this.update({
      call: 'calling',
      incoming,
      held: false,
      dtmfLog: '',
      remoteUri: remoteUser,
      remoteDisplayName,
      callStartedAt: null,
      transferState: 'idle',
      consultTarget: null,
      consultCall: 'none',
      error: undefined,
    });
    session.stateChange.addListener((st) => {
      if (this.session !== session) return;
      if (st === SessionState.Established) {
        this.feedback.stopRingtone();
        established = true;
        this.attachRemoteAudio(session);
        this.applyMute(session);
        this.update({ call: 'established', callStartedAt: Date.now() });
      } else if (st === SessionState.Terminated) {
        this.feedback.stopRingtone();
        this.session = undefined;
        const consult = this.consultSession;
        this.consultSession = undefined;
        if (consult && consult.state !== SessionState.Terminated) {
          void consult.bye().catch(() => undefined);
        }
        this.opts.remoteAudio.srcObject = null;
        const call: CallState = established || this.localHangup ? 'terminated' : 'failed';
        this.update({
          call,
          incoming: false,
          held: false,
          remoteUri: null,
          remoteDisplayName: null,
          callStartedAt: null,
          transferState: 'idle',
          consultTarget: null,
          consultCall: 'none',
        });
        if (call === 'terminated') {
          this.terminatedResetTimer = setTimeout(() => {
            this.terminatedResetTimer = undefined;
            if (!this.session && this.s.call === 'terminated') this.update({ call: 'none' });
          }, TERMINATED_RESET_MS);
        }
      }
    });
  }

  /** A call that could not be set up (SDP, ICE, transport). Microphone failures never get here (see the factory). */
  private callError(err: Error): void {
    this.feedback.stopRingtone();
    this.update({ error: `Call failed: ${err.message}` });
    if (this.session && this.session.state !== SessionState.Terminated) void this.hangup();
    else if (!this.session) this.update({ call: 'failed' });
  }

  private clearTerminatedReset(): void {
    if (this.terminatedResetTimer) clearTimeout(this.terminatedResetTimer);
    this.terminatedResetTimer = undefined;
  }

  private sdh(session: Session | undefined = this.session): SessionDescriptionHandler | undefined {
    return session?.sessionDescriptionHandler as SessionDescriptionHandler | undefined;
  }

  private peerConnection(session: Session | undefined = this.session): RTCPeerConnection | undefined {
    return this.sdh(session)?.peerConnection;
  }

  private attachRemoteAudio(session: Session | undefined = this.session): void {
    const sdh = this.sdh(session);
    if (!sdh) return;
    const audio = this.opts.remoteAudio;
    audio.srcObject = sdh.remoteMediaStream;
    void audio.play().catch(() => undefined);
  }

  private applyMute(session: Session | undefined = this.session): void {
    const pc = this.peerConnection(session);
    if (!pc) return;
    const isMuted = session === this.session ? this.s.muted || this.s.held : this.s.muted;
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind === 'audio') sender.track.enabled = !isMuted;
    }
  }

  private update(patch: Partial<Snapshot>): void {
    this.s = { ...this.s, ...patch };
    this.opts.onChange(this.snapshot);
  }
}

type Report = Record<string, unknown> & { id: string; type: string };
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function summariseStats(report: RTCStatsReport): Omit<PhoneStats, 'micState'> {
  const all = new Map<string, Report>();
  report.forEach((r: Report) => all.set(r.id, r));
  const list = [...all.values()];
  const inbound = list.find((r) => r.type === 'inbound-rtp' && (r.kind ?? r.mediaType) === 'audio');
  const outbound = list.find((r) => r.type === 'outbound-rtp' && (r.kind ?? r.mediaType) === 'audio');
  const codec = (inbound?.codecId && all.get(inbound.codecId as string)) || (outbound?.codecId && all.get(outbound.codecId as string));

  const transport = list.find((r) => r.type === 'transport' && r.selectedCandidatePairId);
  const pair =
    (transport && all.get(transport.selectedCandidatePairId as string)) ||
    list.find((r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
  const local = pair ? all.get(pair.localCandidateId as string) : undefined;
  const remote = pair ? all.get(pair.remoteCandidateId as string) : undefined;

  const stats: Omit<PhoneStats, 'micState'> = {
    packetsReceived: Number(inbound?.packetsReceived ?? 0),
    packetsSent: Number(outbound?.packetsSent ?? 0),
    totalAudioEnergy: Number(inbound?.totalAudioEnergy ?? 0),
    codec: str((codec as Report | undefined)?.mimeType),
    clockRate: Number((codec as Report | undefined)?.clockRate ?? 0),
    localCandidateType: str(local?.candidateType),
    remoteCandidateType: str(remote?.candidateType),
  };
  if (str(local?.relayProtocol)) stats.relayProtocol = str(local?.relayProtocol);
  return stats;
}
