import { Inject, Injectable } from '@nestjs/common';
import type { DialerState, DialerSessionPhase } from '@azidtalk/shared-types';
import type { Redis } from 'ioredis';
import { DependencyUnavailableError } from '../../common/contracts/index.js';
import { parseTenantId, type TenantId } from '../../database/tenant-id.js';
import { REDIS_CLIENT } from '../../redis/redis.constants.js';
import { DIALER_POP_DUE_LUA, DIALER_REAP_EXPIRED_LUA, DIALER_REQUEUE_LUA } from './dialer-lua.js';

/** Per-agent dial chain, as read back from Redis by `status`. */
export interface DialerSessionFields {
  readonly phase: DialerSessionPhase;
  readonly nextDialAtMs: number | null;
  readonly contactId: string | null;
  readonly callId: string | null;
}

export interface DialerCounts {
  readonly queued: number;
  readonly inFlight: number;
}

export interface DialerQueueEntry {
  readonly contactId: string;
  readonly dueAtMs: number;
}

/** What the engine needs from the queue. The Redis class implements it; the unit tests use an in-memory twin. */
export interface DialerQueuePort {
  enqueue(tenantId: TenantId, campaignId: string, entries: readonly DialerQueueEntry[]): Promise<number>;
  popDue(tenantId: TenantId, campaignId: string, nowMs: number, leaseMs: number): Promise<string | null>;
  schedule(tenantId: TenantId, campaignId: string, contactId: string, dueAtMs: number): Promise<void>;
  complete(tenantId: TenantId, campaignId: string, contactId: string): Promise<void>;
  renewLease(tenantId: TenantId, campaignId: string, contactId: string, nowMs: number, leaseMs: number): Promise<void>;
  reapExpired(tenantId: TenantId, campaignId: string, nowMs: number): Promise<number>;
  getState(tenantId: TenantId, campaignId: string): Promise<DialerState>;
  setState(tenantId: TenantId, campaignId: string, state: DialerState): Promise<void>;
  counts(tenantId: TenantId, campaignId: string): Promise<DialerCounts>;
  registerCampaign(tenantId: TenantId, campaignId: string): Promise<void>;
  listCampaigns(): Promise<Array<{ tenantId: TenantId; campaignId: string }>>;
  setSession(tenantId: TenantId, campaignId: string, agentUserId: string, session: DialerSessionFields): Promise<void>;
  getSession(tenantId: TenantId, campaignId: string, agentUserId: string): Promise<DialerSessionFields | null>;
  clearSession(tenantId: TenantId, campaignId: string, agentUserId: string): Promise<void>;
}

/** Campaigns the reaper walks (one SET member per running campaign: `<tenant>:<campaign>`). */
export const DIALER_CAMPAIGNS_KEY = 'dialer:campaigns';
const SESSION_TTL_SECONDS = 6 * 60 * 60;
const STATES: ReadonlySet<string> = new Set(['RUNNING', 'PAUSED', 'STOPPED']);
const PHASES: ReadonlySet<string> = new Set(['COUNTDOWN', 'WAITING', 'IN_CALL']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTACT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function assertUuid(value: string): void {
  if (!UUID_RE.test(value)) throw new TypeError('id must be a UUID');
}

function assertContactId(value: string): void {
  if (!CONTACT_ID_RE.test(value)) throw new TypeError('contactId is malformed');
}

function assertMs(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('time must be a non-negative integer (ms)');
}

/**
 * The Redis power-dialer queue (vault 07_Redis_Realtime_Presence §3). Keys are namespaced by tenant and campaign:
 * `dialer:{tenant}:{campaign}` (the queue), `…:inflight` (leases), `…:state`, `…:session:{agentUserId}`.
 * Every command here is one atomic Redis operation, so concurrent workers can never receive the same contact.
 */
@Injectable()
export class DialerQueue implements DialerQueuePort {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  private base(tenantId: TenantId, campaignId: string): string {
    assertUuid(campaignId);
    return `dialer:${parseTenantId(tenantId)}:${campaignId}`;
  }

  /** Enqueue in upload order. `NX`: a contact already queued keeps its place. Returns how many were added. */
  async enqueue(tenantId: TenantId, campaignId: string, entries: readonly DialerQueueEntry[]): Promise<number> {
    const key = this.base(tenantId, campaignId);
    for (const e of entries) {
      assertContactId(e.contactId);
      assertMs(e.dueAtMs);
    }
    if (entries.length === 0) return 0;
    return this.run(async () => {
      const multi = this.redis.multi();
      for (const e of entries) multi.zadd(key, 'NX', e.dueAtMs, e.contactId);
      const replies = await multi.exec();
      if (!replies) throw new Error('transaction aborted');
      return replies.reduce((sum, [err, res]) => {
        if (err) throw err;
        return sum + Number(res);
      }, 0);
    });
  }

  /** Atomically takes the earliest due contact (see `DIALER_POP_DUE_LUA`). Null when nothing is due or not RUNNING. */
  async popDue(tenantId: TenantId, campaignId: string, nowMs: number, leaseMs: number): Promise<string | null> {
    assertMs(nowMs);
    assertMs(leaseMs);
    const base = this.base(tenantId, campaignId);
    const res: unknown = await this.run(() =>
      this.redis.eval(DIALER_POP_DUE_LUA, 3, base, `${base}:inflight`, `${base}:state`, String(nowMs), String(nowMs + leaseMs)),
    );
    return typeof res === 'string' ? res : null;
  }

  /** Puts a contact back at `dueAtMs` (a callback or a backoff) and releases its lease. */
  async schedule(tenantId: TenantId, campaignId: string, contactId: string, dueAtMs: number): Promise<void> {
    assertContactId(contactId);
    assertMs(dueAtMs);
    const base = this.base(tenantId, campaignId);
    await this.run(() => this.redis.eval(DIALER_REQUEUE_LUA, 2, base, `${base}:inflight`, contactId, String(dueAtMs)));
  }

  /** The call for this contact is over and nothing is scheduled: release the lease, drop it from the queue. */
  async complete(tenantId: TenantId, campaignId: string, contactId: string): Promise<void> {
    assertContactId(contactId);
    const base = this.base(tenantId, campaignId);
    await this.run(() => this.redis.zrem(`${base}:inflight`, contactId));
  }

  /** Extends the lease of a contact whose call is still live. A lease that has already expired is not revived. */
  async renewLease(tenantId: TenantId, campaignId: string, contactId: string, nowMs: number, leaseMs: number): Promise<void> {
    assertContactId(contactId);
    assertMs(nowMs);
    assertMs(leaseMs);
    const base = this.base(tenantId, campaignId);
    await this.run(() => this.redis.zadd(`${base}:inflight`, 'XX', nowMs + leaseMs, contactId));
  }

  async reapExpired(tenantId: TenantId, campaignId: string, nowMs: number): Promise<number> {
    assertMs(nowMs);
    const base = this.base(tenantId, campaignId);
    const res: unknown = await this.run(() =>
      this.redis.eval(DIALER_REAP_EXPIRED_LUA, 2, base, `${base}:inflight`, String(nowMs)),
    );
    return typeof res === 'number' ? res : 0;
  }

  async getState(tenantId: TenantId, campaignId: string): Promise<DialerState> {
    const raw = await this.run(() => this.redis.get(`${this.base(tenantId, campaignId)}:state`));
    return raw !== null && STATES.has(raw) ? (raw as DialerState) : 'IDLE';
  }

  async setState(tenantId: TenantId, campaignId: string, state: DialerState): Promise<void> {
    if (!STATES.has(state)) throw new TypeError('invalid dialer state');
    await this.run(() => this.redis.set(`${this.base(tenantId, campaignId)}:state`, state));
  }

  async counts(tenantId: TenantId, campaignId: string): Promise<DialerCounts> {
    const base = this.base(tenantId, campaignId);
    const replies = await this.run(() => this.redis.multi().zcard(base).zcard(`${base}:inflight`).exec());
    const [queuedReply, inFlightReply] = (replies ?? []) as Array<[Error | null, unknown]>;
    if (!queuedReply || !inFlightReply) throw new DependencyUnavailableError('redis');
    const err = queuedReply[0] ?? inFlightReply[0];
    if (err) throw new DependencyUnavailableError('redis', { cause: err });
    return { queued: Number(queuedReply[1]), inFlight: Number(inFlightReply[1]) };
  }

  async registerCampaign(tenantId: TenantId, campaignId: string): Promise<void> {
    const member = `${parseTenantId(tenantId)}:${campaignId}`;
    assertUuid(campaignId);
    await this.run(() => this.redis.sadd(DIALER_CAMPAIGNS_KEY, member));
  }

  async listCampaigns(): Promise<Array<{ tenantId: TenantId; campaignId: string }>> {
    const members = await this.run(() => this.redis.smembers(DIALER_CAMPAIGNS_KEY));
    const out: Array<{ tenantId: TenantId; campaignId: string }> = [];
    for (const m of members) {
      const [t, c] = m.split(':');
      if (t === undefined || c === undefined || !UUID_RE.test(c)) continue;
      const parsed = parseTenantId(t);
      out.push({ tenantId: parsed, campaignId: c });
    }
    return out;
  }

  async setSession(tenantId: TenantId, campaignId: string, agentUserId: string, session: DialerSessionFields): Promise<void> {
    if (!PHASES.has(session.phase)) throw new TypeError('invalid session phase');
    assertUuid(agentUserId);
    const key = `${this.base(tenantId, campaignId)}:session:${agentUserId}`;
    await this.run(async () => {
      const multi = this.redis.multi();
      multi.hset(key, {
        phase: session.phase,
        nextDialAtMs: session.nextDialAtMs === null ? '' : String(session.nextDialAtMs),
        contactId: session.contactId ?? '',
        callId: session.callId ?? '',
      });
      multi.expire(key, SESSION_TTL_SECONDS);
      await multi.exec();
    });
  }

  async getSession(tenantId: TenantId, campaignId: string, agentUserId: string): Promise<DialerSessionFields | null> {
    assertUuid(agentUserId);
    const key = `${this.base(tenantId, campaignId)}:session:${agentUserId}`;
    const h = await this.run(() => this.redis.hgetall(key));
    if (!h || !h['phase'] || !PHASES.has(h['phase'])) return null;
    return {
      phase: h['phase'] as DialerSessionPhase,
      nextDialAtMs: h['nextDialAtMs'] ? Number(h['nextDialAtMs']) : null,
      contactId: h['contactId'] ? h['contactId'] : null,
      callId: h['callId'] ? h['callId'] : null,
    };
  }

  async clearSession(tenantId: TenantId, campaignId: string, agentUserId: string): Promise<void> {
    assertUuid(agentUserId);
    await this.run(() => this.redis.del(`${this.base(tenantId, campaignId)}:session:${agentUserId}`));
  }

  /** Fail closed (ADR-0003 spirit): a Redis error is a 503, never a silent "nothing to dial" or a double dial. */
  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof TypeError) throw err;
      throw new DependencyUnavailableError('redis', { cause: err });
    }
  }
}
