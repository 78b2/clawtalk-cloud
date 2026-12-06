import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { Logger } from '@nestjs/common';
import { EslParser, type EslFrame } from './esl-parser.js';

export const ESL_LIVENESS_TIMEOUT_MS = 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
/** Attempt index whose backoff is the maximum (1000 * 2**5 > 30 s). Used after an auth failure. */
const MAX_BACKOFF_ATTEMPT = 5;

/** Spec 21 §6: exactly these six events, JSON format. */
export const ESL_EVENTS = [
  'CHANNEL_CREATE',
  'CHANNEL_ANSWER',
  'CHANNEL_BRIDGE',
  'CHANNEL_HANGUP_COMPLETE',
  'BACKGROUND_JOB',
  'HEARTBEAT',
] as const;
const ESL_SUBSCRIPTION = `event json ${ESL_EVENTS.join(' ')}`;
/**
 * Events a playback waiter needs on top of the six above (Sprint 12, vault 36). They are added by a second `event json`
 * only when a playback starts, so the default subscription and its acknowledgement are unchanged.
 */
export const EXTRA_ESL_EVENTS = ['PLAYBACK_STOP'] as const;
const EXTRA_SUBSCRIPTION = `event json ${EXTRA_ESL_EVENTS.join(' ')}`;

/** A command line may never contain CR/LF: that would end the frame and inject a second command. */
const SINGLE_LINE_RE = /^[^\r\n]+$/;

/** 1, 2, 4 … 30 s with ±20 % jitter (spec 21 §6). */
export function computeBackoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.8 + 0.4 * random()));
}

export interface EslConnectionOptions {
  host: string;
  port: number;
  password: string;
  connect?: (options: net.TcpNetConnectOpts) => net.Socket;
  random?: () => number;
}

interface PendingApi {
  readonly command: string;
  readonly resolve: (value: string) => void;
  readonly reject: (err: Error) => void;
  timer: NodeJS.Timeout | undefined;
  sent: boolean;
}

interface PendingJob {
  readonly resolve: (result: string) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * Replies that arrive in the ready stage, in send order: a `bgapi` submission (matched by its Job-UUID) or a control
 * command such as a second `event json` (matched by its `command/reply`). One FIFO, so the two kinds cannot be confused.
 */
type PendingReply =
  { readonly kind: 'bgapi'; readonly jobUuid: string } | { readonly kind: 'control'; readonly done: (ok: boolean, reply: string) => void };

type Stage = 'await_auth_challenge' | 'await_auth_reply' | 'await_event_reply' | 'ready';

/**
 * One FreeSWITCH node over `node:net` (spec 21 D19, §6).
 *
 * Interface:
 * - `start()` / `stop()`; emits `connected`, `disconnected`, `authFailed` and `event` (the parsed event JSON).
 * - `api(cmd)`: serialized, one in flight, 10 s timeout. A timeout drops the socket (a late reply would desync).
 * - `bgapi(cmd)`: sends OUR `Job-UUID:` header and resolves with the matching BACKGROUND_JOB body, 10 s timeout.
 *   Order of replies and jobs does not matter.
 * - While disconnected every command rejects at once; nothing is queued across reconnects.
 * - Backoff 1 … 30 s ±20 %; liveness reconnect after 60 s without any frame; after an auth failure the next attempt
 *   waits the maximum backoff and an ERROR is logged. The password is never logged.
 */
export class EslConnection extends EventEmitter {
  private readonly logger: Logger;
  private readonly parser = new EslParser();
  private readonly apiQueue: PendingApi[] = [];
  /** Sent ready-stage commands still waiting for their `command/reply`, in send order. */
  private readonly replyOrder: PendingReply[] = [];
  private readonly jobs = new Map<string, PendingJob>();
  /** The in-flight or completed EXTRA_ESL_EVENTS subscription of this connection; null after a teardown. */
  private extraSubscription: Promise<void> | null = null;

  private socket: net.Socket | null = null;
  private stage: Stage = 'await_auth_challenge';
  private started = false;
  private connected = false;
  private authFailed = false;
  private attempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private livenessTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: EslConnectionOptions) {
    super();
    this.logger = new Logger(`EslConnection:${opts.host}:${opts.port}`);
  }

  get node(): string {
    return `${this.opts.host}:${this.opts.port}`;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.attempt = 0;
    this.connectNow();
  }

  stop(): void {
    this.started = false;
    this.teardown(new Error('ESL client stopped'));
  }

  api(command: string, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<string> {
    if (!SINGLE_LINE_RE.test(command)) return Promise.reject(new TypeError('ESL command must be one line'));
    if (!this.isWritable()) return Promise.reject(new Error(`ESL node ${this.node} is not connected`));
    return new Promise<string>((resolve, reject) => {
      const entry: PendingApi = { command, resolve, reject, timer: undefined, sent: false };
      entry.timer = setTimeout(() => {
        const idx = this.apiQueue.indexOf(entry);
        if (idx !== -1) this.apiQueue.splice(idx, 1);
        reject(new Error(`ESL api timeout after ${timeoutMs} ms`));
        // Only a SENT command can get a late api/response that would be matched to the next command.
        if (entry.sent) this.socket?.destroy();
      }, timeoutMs);
      this.apiQueue.push(entry);
      this.flushApi();
    });
  }

  bgapi(command: string, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<string> {
    if (!SINGLE_LINE_RE.test(command)) return Promise.reject(new TypeError('ESL command must be one line'));
    if (!this.isWritable()) return Promise.reject(new Error(`ESL node ${this.node} is not connected`));
    const jobUuid = randomUUID();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.jobs.delete(jobUuid)) reject(new Error(`ESL bgapi timeout after ${timeoutMs} ms`));
      }, timeoutMs);
      // Registered BEFORE writing: FreeSWITCH may deliver BACKGROUND_JOB before or after the command/reply.
      this.jobs.set(jobUuid, { resolve, reject, timer });
      this.replyOrder.push({ kind: 'bgapi', jobUuid });
      this.socket!.write(`bgapi ${command}\nJob-UUID: ${jobUuid}\n\n`);
    });
  }

  /**
   * Adds EXTRA_ESL_EVENTS to this connection's subscription, once per connection (ready stage only). Concurrent callers
   * share the one command. A reply that never comes drops the socket, as `api` does, so the next reply is never mismatched.
   */
  ensureExtraEvents(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<void> {
    if (this.extraSubscription) return this.extraSubscription;
    if (!this.isWritable() || this.stage !== 'ready') {
      return Promise.reject(new Error(`ESL node ${this.node} is not connected`));
    }
    const pending = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`ESL event subscription timeout after ${timeoutMs} ms`));
        this.socket?.destroy();
      }, timeoutMs);
      this.replyOrder.push({
        kind: 'control',
        done: (ok, reply) => {
          clearTimeout(timer);
          if (ok) resolve();
          else reject(new Error(reply || 'ESL event subscription rejected'));
        },
      });
      this.socket!.write(`${EXTRA_SUBSCRIPTION}\n\n`);
    });
    this.extraSubscription = pending;
    pending.catch(() => {
      if (this.extraSubscription === pending) this.extraSubscription = null;
    });
    return pending;
  }

  private isWritable(): boolean {
    return this.connected && this.socket !== null && !this.socket.destroyed;
  }

  private connectNow(): void {
    if (!this.started) return;
    this.clearTimers();
    this.parser.reset();
    this.connected = false;
    this.authFailed = false;
    this.stage = 'await_auth_challenge';

    const connectFn = this.opts.connect ?? ((o: net.TcpNetConnectOpts) => net.connect(o));
    const socket = connectFn({ host: this.opts.host, port: this.opts.port });
    this.socket = socket;

    socket.on('connect', () => this.resetLiveness());
    socket.on('data', (chunk: Buffer | string) => {
      if (this.socket !== socket) return;
      this.resetLiveness();
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      for (const frame of this.parser.push(buf)) {
        if (this.socket !== socket) return;
        this.handleFrame(frame);
      }
    });
    socket.on('error', (err: Error) => {
      this.logger.warn(`ESL socket error on ${this.node}: ${err.message}`);
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      // A close while waiting for the auth reply is treated as an auth failure too.
      const authFailed = this.authFailed || this.stage === 'await_auth_reply';
      this.teardown(new Error(`ESL connection closed (${this.node})`));
      this.scheduleReconnect(authFailed);
    });
  }

  private handleFrame(frame: EslFrame): void {
    const contentType = frame.headers['content-type'] ?? '';

    switch (contentType) {
      case 'auth/request':
        if (this.stage === 'await_auth_challenge') {
          // L9 (second gate after env validation): a CR/LF would end the frame and inject a command.
          if (!SINGLE_LINE_RE.test(this.opts.password)) {
            this.logger.error(`ESL password for ${this.node} is empty or contains CR/LF: not sending auth`);
            this.authFailed = true;
            this.socket?.destroy();
            return;
          }
          this.stage = 'await_auth_reply';
          this.socket?.write(`auth ${this.opts.password}\n\n`);
        }
        return;

      case 'command/reply':
        this.handleCommandReply(frame);
        return;

      case 'api/response': {
        const head = this.apiQueue[0];
        if (head?.sent) {
          this.apiQueue.shift();
          clearTimeout(head.timer);
          head.resolve(frame.textBody);
          this.flushApi();
        }
        return;
      }

      case 'text/disconnect-notice':
        this.logger.warn(`ESL disconnect notice from ${this.node}`);
        this.socket?.destroy();
        return;

      case 'text/event-json':
        if (frame.json) this.handleEvent(frame.json, frame.textBody);
        return;

      default:
        return;
    }
  }

  private handleCommandReply(frame: EslFrame): void {
    const reply = frame.headers['reply-text'] ?? '';
    const ok = reply.startsWith('+OK');

    if (this.stage === 'await_auth_reply') {
      if (ok) {
        this.stage = 'await_event_reply';
        this.socket?.write(`${ESL_SUBSCRIPTION}\n\n`);
      } else {
        this.authFailed = true;
        this.logger.error(`ESL authentication rejected by ${this.node}; retrying after the maximum backoff`);
        this.emit('authFailed');
        this.socket?.destroy();
      }
      return;
    }

    if (this.stage === 'await_event_reply') {
      if (ok) {
        this.stage = 'ready';
        this.connected = true;
        this.attempt = 0;
        this.emit('connected');
      } else {
        this.logger.error(`ESL event subscription rejected by ${this.node}`);
        this.socket?.destroy();
      }
      return;
    }

    // Ready: the command/replies are our bgapi submissions and control commands, answered in send order.
    const slot = this.replyOrder.shift();
    if (slot?.kind === 'control') {
      slot.done(ok, reply);
      return;
    }
    const expected = slot?.jobUuid;
    const jobUuid = frame.headers['job-uuid'] ?? expected;
    if (jobUuid === undefined) return;
    if (expected !== undefined && jobUuid !== expected) {
      this.logger.warn(`ESL bgapi reply Job-UUID mismatch on ${this.node}`);
    }
    if (!ok) this.settleJob(jobUuid, new Error(reply || 'ESL bgapi command failed'));
  }

  private handleEvent(ev: Record<string, unknown>, rawBody: string): void {
    if (ev['Event-Name'] === 'BACKGROUND_JOB' && typeof ev['Job-UUID'] === 'string') {
      const body = typeof ev['_body'] === 'string' ? ev['_body'] : rawBody;
      this.settleJob(ev['Job-UUID'], body);
    }
    this.emit('event', ev);
  }

  private settleJob(jobUuid: string, outcome: string | Error): void {
    const job = this.jobs.get(jobUuid);
    if (!job) return;
    this.jobs.delete(jobUuid);
    clearTimeout(job.timer);
    if (outcome instanceof Error) job.reject(outcome);
    else job.resolve(outcome);
  }

  private flushApi(): void {
    const head = this.apiQueue[0];
    if (!head || head.sent || !this.isWritable()) return;
    head.sent = true;
    this.socket!.write(`api ${head.command}\n\n`);
  }

  private resetLiveness(): void {
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = null;
    if (!this.started) return;
    this.livenessTimer = setTimeout(() => {
      this.logger.warn(`ESL liveness timeout (${ESL_LIVENESS_TIMEOUT_MS} ms without frames) on ${this.node}`);
      this.socket?.destroy();
    }, ESL_LIVENESS_TIMEOUT_MS);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.reconnectTimer = null;
    this.livenessTimer = null;
  }

  /** Drops the socket and fails every pending command. Idempotent. */
  private teardown(reason: Error): void {
    this.clearTimers();
    const sock = this.socket;
    const wasConnected = this.connected;
    this.socket = null;
    this.connected = false;
    if (sock && !sock.destroyed) sock.destroy();

    for (const pending of this.apiQueue.splice(0)) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    for (const pending of this.replyOrder.splice(0)) {
      if (pending.kind === 'control') pending.done(false, reason.message);
    }
    this.extraSubscription = null;
    for (const [id, job] of this.jobs) {
      clearTimeout(job.timer);
      this.jobs.delete(id);
      job.reject(reason);
    }
    if (sock) this.emit('disconnected', { wasConnected });
  }

  private scheduleReconnect(authFailed: boolean): void {
    if (!this.started) return;
    const delay = computeBackoffMs(authFailed ? MAX_BACKOFF_ATTEMPT : this.attempt, this.opts.random);
    this.attempt = Math.min(this.attempt + 1, MAX_BACKOFF_ATTEMPT);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectNow();
    }, delay);
  }
}
