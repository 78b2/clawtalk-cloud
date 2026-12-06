import { randomUUID } from 'node:crypto';
import type net from 'node:net';
import { EslParser, type EslFrame } from '../telephony/esl/esl-parser.js';

export interface PlayAndGetDigitsOptions {
  readonly min: number;
  readonly max: number;
  readonly tries: number;
  readonly timeoutMs: number;
  readonly terminators: string;
  readonly file: string;
  readonly invalidFile: string;
  readonly varName: string;
  readonly regex: string;
}

export interface BridgeResult {
  /** When the call was answered by the far end (ms since epoch), or null when it never was. */
  readonly answeredAtMs: number | null;
  readonly answered: boolean;
  readonly answeredSipUser: string | null;
  readonly disposition: string;
  readonly cause: string;
}

export interface OutboundChannelInfo {
  readonly callUuid: string;
  readonly dialedNumber: string;
  readonly callerNumber: string;
  readonly initialTenantSlug: string | null;
  readonly isExternalTrunkInbound?: boolean;
}

export interface BridgeOptions {
  readonly onAnswered?: (atMs: number) => void;
}

export interface EslChannelSession {
  readonly info: OutboundChannelInfo;
  readonly hungUp: boolean;
  answer(): Promise<void>;
  setVar(name: string, value: string): Promise<void>;
  exportVar?(name: string, value: string): Promise<void>;
  playback(file: string): Promise<void>;
  playAndGetDigits(opts: PlayAndGetDigitsOptions): Promise<string | null>;
  /** `onAnswered` fires the moment the far end answers, not when the call ends (Sprint 7 wallboard). */
  bridge(dialString: string, opts?: BridgeOptions): Promise<BridgeResult>;
  recordFile(containerPath: string, maxSeconds: number): Promise<void>;
  startSessionRecording(containerPath: string): Promise<void>;
  hangup(cause?: string): Promise<void>;
  /** null: no hangup seen on this socket (e.g. the call was transferred away). */
  waitForHangupComplete(timeoutMs?: number): Promise<{ billsec: number } | null>;
  close(): void;
}

/** The channel variable Kamailio's verified identity was promoted into (dialplan `azid_context`), never a client header. */
const SLUG_FIELD = 'variable_azid_tenant_slug';

/** Above the dialplan's own 4 h limit, so it never cuts a live call. */
const MAX_CALL_MS = (4 * 3600 + 60) * 1000;

function safeDecode(val: string | undefined): string | undefined {
  if (val === undefined) return undefined;
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

function readEventField(frame: EslFrame, key: string): string | undefined {
  if (frame.json) {
    const v = frame.json[key];
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return String(v);
  }
  return safeDecode(frame.headers[key.toLowerCase()]);
}

function eventName(frame: EslFrame): string {
  return (readEventField(frame, 'Event-Name') ?? '').toUpperCase();
}

function extractSipUserFromString(raw: string | undefined): string | null {
  if (!raw) return null;
  const m = /(?:^|\/)([a-z0-9]{3,20}-[0-9]{3,6})(?:@|$)/i.exec(raw);
  return m ? m[1]!.toLowerCase() : null;
}

/**
 * Wraps one TCP Outbound ESL socket (`socket <host>:<port> async full`) connected from FreeSWITCH.
 */
export class OutboundEslSocketSession implements EslChannelSession {
  readonly info: OutboundChannelInfo;
  private readonly parser = new EslParser();
  private readonly commandReplyWaiters: Array<(frame: EslFrame) => void> = [];
  private readonly eventListeners = new Set<(frame: EslFrame) => void>();
  private hangupCompleteInfo: { billsec: number } | null = null;
  private isHungUp = false;
  private answered = false;

  private constructor(
    private readonly socket: net.Socket,
    initialHeaders: Record<string, string>,
  ) {
    const uuid = safeDecode(initialHeaders['unique-id']) ?? safeDecode(initialHeaders['channel-unique-id']) ?? '';
    const dialed =
      safeDecode(initialHeaders['variable_azid_dialed_number']) ??
      safeDecode(initialHeaders['caller-destination-number']) ??
      '';
    const caller =
      safeDecode(initialHeaders['caller-caller-id-number']) ??
      safeDecode(initialHeaders['variable_effective_caller_id_number']) ??
      'anonymous';
    const slug = safeDecode(initialHeaders[SLUG_FIELD]) ?? null;
    const sofiaProfile = safeDecode(initialHeaders['variable_sofia_profile_name']);
    const trunkTag = safeDecode(initialHeaders['variable_azid_trunk_inbound']);

    this.info = {
      callUuid: uuid.toLowerCase(),
      dialedNumber: dialed,
      callerNumber: caller,
      initialTenantSlug: slug && /^[a-z0-9]{3,20}$/.test(slug) ? slug : null,
      isExternalTrunkInbound: sofiaProfile === 'external' && trunkTag === 'telnyx',
    };

    this.socket.on('close', () => {
      this.isHungUp = true;
      this.drainWaitersWithSyntheticHangup();
    });
    this.socket.on('error', () => {
      this.isHungUp = true;
      this.drainWaitersWithSyntheticHangup();
    });
  }

  get hungUp(): boolean {
    return this.isHungUp;
  }

  static async attach(socket: net.Socket, timeoutMs = 8000): Promise<OutboundEslSocketSession> {
    const parser = new EslParser();
    const initialFrame = await new Promise<EslFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Outbound ESL connect handshake timeout'));
      }, timeoutMs);

      const bufferedFrames: EslFrame[] = [];
      const onData = (chunk: Buffer) => {
        const frames = parser.push(chunk);
        bufferedFrames.push(...frames);
        const first = bufferedFrames.shift();
        if (first) {
          cleanup();
          resolve(first);
        }
      };
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('Outbound ESL socket closed during connect'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onErr);
        socket.off('close', onClose);
      };

      socket.on('data', onData);
      socket.on('error', onErr);
      socket.on('close', onClose);
      socket.write('connect\n\n');
    });

    const session = new OutboundEslSocketSession(socket, initialFrame.headers);
    socket.on('data', (chunk: Buffer) => session.onChunk(chunk));

    await session.sendRawCommand('myevents json\n\n');
    await session.sendRawCommand('linger 5\n\n');
    return session;
  }

  private onChunk(chunk: Buffer): void {
    for (const frame of this.parser.push(chunk)) {
      const ct = (frame.headers['content-type'] ?? '').toLowerCase();
      if (ct === 'command/reply') {
        const waiter = this.commandReplyWaiters.shift();
        if (waiter) waiter(frame);
        continue;
      }
      const ev = eventName(frame);
      if (ev === 'CHANNEL_HANGUP' || ev === 'CHANNEL_HANGUP_COMPLETE') {
        this.isHungUp = true;
        if (ev === 'CHANNEL_HANGUP_COMPLETE') {
          const billsec = Number(readEventField(frame, 'variable_billsec') ?? '0');
          this.hangupCompleteInfo = { billsec: Number.isFinite(billsec) && billsec >= 0 ? Math.floor(billsec) : 0 };
        }
      }
      for (const listener of [...this.eventListeners]) {
        listener(frame);
      }
    }
  }

  private drainWaitersWithSyntheticHangup(): void {
    while (this.commandReplyWaiters.length > 0) {
      const w = this.commandReplyWaiters.shift()!;
      w({ headers: { 'reply-text': '-ERR disconnected' }, body: Buffer.alloc(0), textBody: '' });
    }
    for (const listener of [...this.eventListeners]) {
      listener({ headers: {}, body: Buffer.alloc(0), textBody: '', json: { 'Event-Name': 'CHANNEL_HANGUP_COMPLETE' } });
    }
  }

  private sendRawCommand(raw: string): Promise<EslFrame> {
    if (this.socket.destroyed) {
      return Promise.resolve({ headers: { 'reply-text': '-ERR closed' }, body: Buffer.alloc(0), textBody: '' });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.commandReplyWaiters.indexOf(onReply);
        if (idx >= 0) this.commandReplyWaiters.splice(idx, 1);
        resolve({ headers: { 'reply-text': '-ERR timeout' }, body: Buffer.alloc(0), textBody: '' });
      }, 10_000);
      const onReply = (frame: EslFrame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      this.commandReplyWaiters.push(onReply);
      this.socket.write(raw);
    });
  }

  private async executeApp(app: string, arg?: string, timeoutMs = 120_000): Promise<EslFrame | null> {
    if (this.isHungUp || this.socket.destroyed) return null;
    // One newline would end this header and start attacker-chosen ones.
    if (arg !== undefined && /[\r\n]/.test(arg)) throw new TypeError('ESL argument cannot contain newlines');
    const eventUuid = randomUUID();
    const lines = [
      // Echoed as Application-UUID, so a late completion of an earlier app can't end this wait.
      `sendmsg ${this.info.callUuid}`,
      'call-command: execute',
      `execute-app-name: ${app}`,
      ...(arg !== undefined && arg.length > 0 ? [`execute-app-arg: ${arg}`] : []),
      `Event-UUID: ${eventUuid}`,
      'event-lock: true',
      '',
      '',
    ];

    let done = false;
    const waitCompletion = new Promise<EslFrame | null>((resolve) => {
      const timer = setTimeout(() => {
        finish(null);
      }, timeoutMs);

      const finish = (f: EslFrame | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.eventListeners.delete(onEvent);
        resolve(f);
      };

      const onEvent = (frame: EslFrame) => {
        const name = eventName(frame);
        if (name === 'CHANNEL_HANGUP' || name === 'CHANNEL_HANGUP_COMPLETE') {
          finish(frame);
          return;
        }
        if (name === 'CHANNEL_EXECUTE_COMPLETE') {
          if (readEventField(frame, 'Application-UUID') === eventUuid) finish(frame);
        }
      };

      this.eventListeners.add(onEvent);
    });

    await this.sendRawCommand(lines.join('\n'));
    return waitCompletion;
  }

  async answer(): Promise<void> {
    if (this.answered) return;
    this.answered = true;
    await this.executeApp('answer', undefined, 15_000);
  }

  async setVar(name: string, value: string): Promise<void> {
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      throw new TypeError('ESL variable cannot contain newlines');
    }
    await this.executeApp('set', `${name}=${value}`, 10_000);
  }

  async exportVar(name: string, value: string): Promise<void> {
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      throw new TypeError('ESL variable cannot contain newlines');
    }
    await this.executeApp('export', `${name}=${value}`, 10_000);
  }

  async playback(file: string): Promise<void> {
    await this.answer();
    await this.executeApp('playback', file, 180_000);
  }

  async playAndGetDigits(opts: PlayAndGetDigitsOptions): Promise<string | null> {
    await this.answer();
    const arg = `${opts.min} ${opts.max} ${opts.tries} ${opts.timeoutMs} ${opts.terminators} ${opts.file} ${opts.invalidFile} ${opts.varName} ${opts.regex}`;
    const frame = await this.executeApp('play_and_get_digits', arg, opts.timeoutMs * opts.tries + 15_000);
    if (!frame) return null;
    const digit = readEventField(frame, `variable_${opts.varName}`);
    return digit && digit.length > 0 ? digit : null;
  }

  async bridge(dialString: string, opts?: BridgeOptions): Promise<BridgeResult> {
    await this.setVar('continue_on_fail', 'true');
    // FreeSWITCH ends the caller's leg when the Agent hangs up, but not when the call was transferred.
    await this.setVar('hangup_after_bridge', 'true');
    await this.executeApp('ring_ready', undefined, 5_000);

    let bridgedSipUser: string | null = null;
    let callWasBridged = false;
    let answeredAtMs: number | null = null;
    const trackBridge = (frame: EslFrame) => {
      const ev = eventName(frame);
      if (ev === 'CHANNEL_BRIDGE' || ev === 'CHANNEL_ANSWER') {
        const sipFromOther =
          extractSipUserFromString(readEventField(frame, 'variable_last_bridge_to')) ??
          extractSipUserFromString(readEventField(frame, 'Other-Leg-Destination-Number')) ??
          extractSipUserFromString(readEventField(frame, 'Other-Leg-Caller-ID-Number')) ??
          extractSipUserFromString(readEventField(frame, 'Other-Leg-Channel-Name')) ??
          extractSipUserFromString(readEventField(frame, 'variable_dialed_user'));
        if (sipFromOther) {
          bridgedSipUser = sipFromOther;
          if (ev === 'CHANNEL_BRIDGE') callWasBridged = true;
          if (answeredAtMs === null) {
            answeredAtMs = Date.now();
            opts?.onAnswered?.(answeredAtMs);
          }
        }
      }
    };
    this.eventListeners.add(trackBridge);
    let execFrame: EslFrame | null;
    try {
      execFrame = await this.executeApp('bridge', dialString, MAX_CALL_MS);
    } finally {
      this.eventListeners.delete(trackBridge);
    }

    const disp = (readEventField(execFrame ?? { headers: {}, body: Buffer.alloc(0), textBody: '' }, 'variable_originate_disposition') ?? '').toUpperCase();
    const cause =
      readEventField(execFrame ?? { headers: {}, body: Buffer.alloc(0), textBody: '' }, 'variable_last_bridge_hangup_cause') ??
      readEventField(execFrame ?? { headers: {}, body: Buffer.alloc(0), textBody: '' }, 'variable_bridge_hangup_cause') ??
      disp;
    const dialledUser =
      bridgedSipUser ??
      extractSipUserFromString(readEventField(execFrame ?? { headers: {}, body: Buffer.alloc(0), textBody: '' }, 'variable_dialed_user')) ??
      extractSipUserFromString(readEventField(execFrame ?? { headers: {}, body: Buffer.alloc(0), textBody: '' }, 'Other-Leg-Channel-Name'));
    const wasAnswered = callWasBridged || disp === 'SUCCESS';
    // A bridge that reports SUCCESS without a bridge event was answered by the time the app returned.
    return {
      answeredAtMs: wasAnswered ? (answeredAtMs ?? Date.now()) : null,
      answered: wasAnswered,
      answeredSipUser: dialledUser,
      disposition: disp || (wasAnswered ? 'SUCCESS' : 'NO_ANSWER'),
      cause: cause || 'NO_ANSWER',
    };
  }

  async recordFile(containerPath: string, maxSeconds: number): Promise<void> {
    await this.answer();
    await this.setVar('record_sample_rate', '8000');
    await this.executeApp('record', `${containerPath} ${maxSeconds} 200 3`, (maxSeconds + 10) * 1000);
  }

  async startSessionRecording(containerPath: string): Promise<void> {
    // record_session needs media, and an unanswered call must not be recorded.
    await this.answer();
    await this.setVar('record_sample_rate', '8000'); // 57 MB per hour instead of 345
    await this.executeApp('record_session', containerPath, 10_000);
  }

  async hangup(cause = 'NORMAL_CLEARING'): Promise<void> {
    if (this.isHungUp || this.socket.destroyed) return;
    await this.executeApp('hangup', cause, 5_000);
    this.isHungUp = true;
  }

  async waitForHangupComplete(timeoutMs = 5000): Promise<{ billsec: number } | null> {
    if (this.hangupCompleteInfo) return this.hangupCompleteInfo;
    if (this.socket.destroyed) return null;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.eventListeners.delete(onEvent);
        resolve(this.hangupCompleteInfo);
      }, timeoutMs);
      const onEvent = (frame: EslFrame) => {
        if (eventName(frame) === 'CHANNEL_HANGUP_COMPLETE') {
          clearTimeout(timer);
          this.eventListeners.delete(onEvent);
          resolve(this.hangupCompleteInfo);
        }
      };
      this.eventListeners.add(onEvent);
    });
  }

  close(): void {
    this.socket.end();
  }
}
