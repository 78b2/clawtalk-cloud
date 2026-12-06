import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  AgentStatus,
  RingStrategy,
  type AgentPresenceMessage,
  type AgentPresenceRecord,
} from '@azidtalk/shared-types';
import type { Redis } from 'ioredis';
import type { Subscription } from 'rxjs';
import {
  type CallEvent,
  CallEventSource,
  DependencyUnavailableError,
  PresenceEventsBus,
  SessionEventsBus,
} from '../../common/contracts/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { TenantId } from '../../database/tenant-id.js';
import { REDIS_CLIENT } from '../../redis/redis.constants.js';

const PRESENCE_TTL_SECONDS = 7 * 24 * 60 * 60;
const CAS_ATTEMPTS = 8;
/** SET only if the value is still what the caller read ('' = missing). */
const CAS_LUA = `
local cur = redis.call('GET', KEYS[1])
if (cur or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1
`;
const STATUS_SET = new Set<string>(Object.values(AgentStatus));

interface StoredPresence {
  status: AgentStatus;
  updatedAt: string;
  afterCallWorkUntil: string | null;
  idleSinceMs: number;
}

interface CachedSipOwner {
  readonly userId: string;
  readonly extension: string | null;
  readonly sipUser: string | null;
}

export interface RingGroupCandidate {
  readonly userId: string;
  readonly sipUser: string;
  readonly extension: string | null;
  readonly priority: number;
}

function presenceKey(tenantId: TenantId, userId: string): string {
  return `presence:t:${tenantId}:u:${userId}`;
}

function sipCacheKey(tenantId: TenantId, sipUser: string): string {
  return `${tenantId}:${sipUser}`;
}

function acwTimerKey(tenantId: TenantId, userId: string): string {
  return `${tenantId}:${userId}`;
}

function parseStoredPresence(raw: string | null): StoredPresence | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as {
      status?: unknown;
      updatedAt?: unknown;
      afterCallWorkUntil?: unknown;
      idleSinceMs?: unknown;
    };
    if (typeof obj.status === 'string' && STATUS_SET.has(obj.status) && typeof obj.updatedAt === 'string') {
      return {
        status: obj.status as AgentStatus,
        updatedAt: obj.updatedAt,
        afterCallWorkUntil: typeof obj.afterCallWorkUntil === 'string' ? obj.afterCallWorkUntil : null,
        idleSinceMs: typeof obj.idleSinceMs === 'number' && Number.isFinite(obj.idleSinceMs) ? obj.idleSinceMs : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function resolveEffectivePresence(stored: StoredPresence | null, nowMs = Date.now()): {
  status: AgentStatus;
  afterCallWorkUntil: string | null;
  idleSinceMs: number;
  updatedAt: string | null;
} {
  if (!stored) {
    return { status: AgentStatus.OFFLINE, afterCallWorkUntil: null, idleSinceMs: 0, updatedAt: null };
  }
  if (stored.status === AgentStatus.WRAP_UP) {
    const untilMs = stored.afterCallWorkUntil ? Date.parse(stored.afterCallWorkUntil) : NaN;
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
      return {
        status: AgentStatus.ONLINE,
        afterCallWorkUntil: null,
        idleSinceMs: stored.idleSinceMs || nowMs,
        updatedAt: stored.updatedAt,
      };
    }
  }
  return {
    status: stored.status,
    afterCallWorkUntil: stored.status === AgentStatus.WRAP_UP ? stored.afterCallWorkUntil : null,
    idleSinceMs: stored.idleSinceMs,
    updatedAt: stored.updatedAt,
  };
}

@Injectable()
export class PresenceService implements OnModuleInit, OnModuleDestroy {
  private readonly activeLegsBySip = new Map<string, Set<string>>();
  /** legId -> where it was counted. A transferred leg can hang up under another SIP User than it started with. */
  private readonly legIndex = new Map<string, { key: string; tenantId: TenantId; sipUser: string; node: string }>();
  private readonly sipOwners = new Map<string, CachedSipOwner>();
  private readonly userInfoCache = new Map<string, { sipUser: string | null; extension: string | null }>();
  private readonly acwTimers = new Map<string, NodeJS.Timeout>();
  private readonly subs: Subscription[] = [];

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CallEventSource) private readonly callEvents: CallEventSource,
    @Inject(PresenceEventsBus) private readonly presenceEvents: PresenceEventsBus,
    @Inject(SessionEventsBus) private readonly sessionEvents: SessionEventsBus,
  ) {}

  onModuleInit(): void {
    this.subs.push(
      this.callEvents.events$.subscribe((ev) => void this.handleCallEvent(ev)),
      // Events lost while ESL was down (or FreeSWITCH restarted) must not leave an Agent "on a call" forever.
      this.callEvents.liveLegs$.subscribe(({ node, legIds }) => {
        for (const [legId, leg] of [...this.legIndex]) {
          if (leg.node === node && !legIds.has(legId)) void this.removeLeg(legId);
        }
      }),
      // A suspension, role or extension change: forget who owned which SIP User.
      this.sessionEvents.events$.subscribe((ev) => this.evictUser(ev.tenantId, ev.userId)),
    );
  }

  onModuleDestroy(): void {
    for (const s of this.subs.splice(0)) s.unsubscribe();
    for (const timer of this.acwTimers.values()) clearTimeout(timer);
    this.acwTimers.clear();
    this.activeLegsBySip.clear();
    this.legIndex.clear();
    this.sipOwners.clear();
    this.userInfoCache.clear();
  }

  async listTenantPresence(tenantId: TenantId): Promise<AgentPresenceRecord[]> {
    const users = await this.prisma.forCurrentTenant((tx) =>
      tx.user.findMany({
        where: { status: 'ACTIVE' },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
        select: {
          id: true,
          firstName: true,
          lastName: true,
          role: true,
          extension: { select: { extensionNumber: true, sipUser: true, enabled: true } },
        },
      }),
    );

    if (users.length === 0) return [];

    const keys = users.map((u) => presenceKey(tenantId, u.id));
    let rawValues: Array<string | null>;
    try {
      rawValues = await this.redis.mget(keys);
    } catch (err) {
      throw new DependencyUnavailableError('redis', { cause: err });
    }

    const fallbackAt = new Date(0).toISOString();
    const nowMs = Date.now();
    return users.map((u, idx) => {
      const ext = u.extension?.enabled ? u.extension.extensionNumber : null;
      const sipUser = u.extension?.enabled ? u.extension.sipUser : null;
      this.cacheOwner(tenantId, u.id, ext, sipUser);
      const parsed = parseStoredPresence(rawValues[idx] ?? null);
      const effective = resolveEffectivePresence(parsed, nowMs);
      const onCall = sipUser !== null && (this.activeLegsBySip.get(sipCacheKey(tenantId, sipUser))?.size ?? 0) > 0;
      return {
        userId: u.id,
        firstName: u.firstName,
        lastName: u.lastName,
        role: u.role,
        extension: ext,
        sipUser,
        status: effective.status,
        onCall,
        afterCallWorkUntil: effective.afterCallWorkUntil,
        updatedAt: effective.updatedAt ?? fallbackAt,
      };
    });
  }

  async setMyStatus(tenantId: TenantId, userId: string, status: AgentStatus): Promise<AgentPresenceMessage> {
    const row = await this.prisma.forCurrentTenant((tx) =>
      tx.user.findUnique({
        where: { id: userId },
        select: {
          extension: { select: { extensionNumber: true, sipUser: true, enabled: true } },
        },
      }),
    );
    const ext = row?.extension?.enabled ? row.extension.extensionNumber : null;
    const sipUser = row?.extension?.enabled ? row.extension.sipUser : null;
    this.cacheOwner(tenantId, userId, ext, sipUser);

    this.clearAcwTimer(tenantId, userId);
    const nowMs = Date.now();
    const updatedAt = new Date(nowMs).toISOString();
    const payload: StoredPresence = {
      status,
      updatedAt,
      afterCallWorkUntil: null,
      idleSinceMs: status === AgentStatus.ONLINE ? nowMs : 0,
    };
    await this.writePresence(tenantId, userId, payload);

    const onCall = sipUser !== null && (this.activeLegsBySip.get(sipCacheKey(tenantId, sipUser))?.size ?? 0) > 0;
    const message: AgentPresenceMessage = {
      userId,
      extension: ext,
      sipUser,
      status,
      onCall,
      afterCallWorkUntil: null,
      updatedAt,
    };
    this.presenceEvents.publish({ tenantId, message });
    return message;
  }

  async completeAcw(tenantId: TenantId, userId: string): Promise<AgentPresenceMessage> {
    const raw = await this.redis.get(presenceKey(tenantId, userId)).catch(() => null);
    const status = resolveEffectivePresence(parseStoredPresence(raw)).status;
    return this.setMyStatus(tenantId, userId, status === AgentStatus.WRAP_UP ? AgentStatus.ONLINE : status);
  }

  /** Transitions an agent into Sprint 5 task 5.9 After-Call Work (`WRAP_UP`) and auto-restores `ONLINE` when elapsed. */
  async enterAcw(
    tenantId: TenantId,
    userId: string,
    acwSeconds: number,
    ownerHint?: { extension: string | null; sipUser: string | null },
  ): Promise<void> {
    if (acwSeconds <= 0) return;
    if (ownerHint) this.cacheOwner(tenantId, userId, ownerHint.extension, ownerHint.sipUser);

    const cached = this.userInfoCache.get(acwTimerKey(tenantId, userId));
    const ext = cached?.extension ?? ownerHint?.extension ?? null;
    const sipUser = cached?.sipUser ?? ownerHint?.sipUser ?? null;

    const nowMs = Date.now();
    const updatedAt = new Date(nowMs).toISOString();
    const untilIso = new Date(nowMs + acwSeconds * 1000).toISOString();
    // Never overrides a status the Agent chose during the call (Break, Busy, Offline).
    const entered = await this.transition(tenantId, userId, (stored) =>
      resolveEffectivePresence(stored).status === AgentStatus.ONLINE
        ? { status: AgentStatus.WRAP_UP, updatedAt, afterCallWorkUntil: untilIso, idleSinceMs: nowMs }
        : null,
    );
    if (!entered) return;

    const onCall = sipUser !== null && (this.activeLegsBySip.get(sipCacheKey(tenantId, sipUser))?.size ?? 0) > 0;
    this.presenceEvents.publish({
      tenantId,
      message: {
        userId,
        extension: ext,
        sipUser,
        status: AgentStatus.WRAP_UP,
        onCall,
        afterCallWorkUntil: untilIso,
        updatedAt,
      },
    });

    this.clearAcwTimer(tenantId, userId);
    const timer = setTimeout(() => {
      this.acwTimers.delete(acwTimerKey(tenantId, userId));
      void this.finishExpiredAcw(tenantId, userId, untilIso);
    }, acwSeconds * 1000);
    timer.unref();
    this.acwTimers.set(acwTimerKey(tenantId, userId), timer);
  }

  /** Orders ring-group candidates according to Sprint 5 task 5.6 (`RING_ALL`, `ROUND_ROBIN`, `LONGEST_IDLE`). */
  async orderRingGroupCandidates(
    tenantId: TenantId,
    groupId: string,
    strategy: RingStrategy,
    members: readonly RingGroupCandidate[],
  ): Promise<RingGroupCandidate[]> {
    if (members.length === 0) return [];
    for (const m of members) this.cacheOwner(tenantId, m.userId, m.extension, m.sipUser);

    const keys = members.map((m) => presenceKey(tenantId, m.userId));
    let rawValues: Array<string | null>;
    try {
      rawValues = await this.redis.mget(keys);
    } catch {
      rawValues = members.map(() => null);
    }

    const nowMs = Date.now();
    const available: Array<RingGroupCandidate & { idleSinceMs: number }> = [];
    for (let i = 0; i < members.length; i++) {
      const member = members[i]!;
      const eff = resolveEffectivePresence(parseStoredPresence(rawValues[i] ?? null), nowMs);
      const onCall = (this.activeLegsBySip.get(sipCacheKey(tenantId, member.sipUser))?.size ?? 0) > 0;
      // Agents explicitly in BREAK / BUSY / OFFLINE / WRAP_UP or on another active call are skipped.
      if (eff.status === AgentStatus.ONLINE && !onCall) {
        available.push({ ...member, idleSinceMs: eff.idleSinceMs || 0 });
      }
    }
    if (available.length <= 1) return available;

    if (strategy === RingStrategy.LONGEST_IDLE) {
      return [...available].sort((a, b) => a.idleSinceMs - b.idleSinceMs || a.priority - b.priority);
    }

    if (strategy === RingStrategy.ROUND_ROBIN) {
      const sorted = [...available].sort((a, b) => a.priority - b.priority || a.userId.localeCompare(b.userId));
      let offset: number;
      try {
        const counter = await this.redis.incr(`ring_rr:g:${groupId}`);
        await this.redis.expire(`ring_rr:g:${groupId}`, PRESENCE_TTL_SECONDS).catch(() => undefined);
        offset = (counter - 1) % sorted.length;
      } catch {
        offset = 0;
      }
      return [...sorted.slice(offset), ...sorted.slice(0, offset)];
    }

    return [...available].sort((a, b) => a.priority - b.priority);
  }

  private async finishExpiredAcw(tenantId: TenantId, userId: string, expectedUntil: string): Promise<void> {
    const nowMs = Date.now();
    const updatedAt = new Date(nowMs).toISOString();
    const done = await this.transition(tenantId, userId, (stored) =>
      stored?.status === AgentStatus.WRAP_UP && stored.afterCallWorkUntil === expectedUntil
        ? { status: AgentStatus.ONLINE, updatedAt, afterCallWorkUntil: null, idleSinceMs: nowMs }
        : null,
    ).catch(() => null);
    if (!done) return;

    const cached = this.userInfoCache.get(acwTimerKey(tenantId, userId));
    const sipUser = cached?.sipUser ?? null;
    const onCall = sipUser !== null && (this.activeLegsBySip.get(sipCacheKey(tenantId, sipUser))?.size ?? 0) > 0;
    this.presenceEvents.publish({
      tenantId,
      message: {
        userId,
        extension: cached?.extension ?? null,
        sipUser,
        status: AgentStatus.ONLINE,
        onCall,
        afterCallWorkUntil: null,
        updatedAt,
      },
    });
  }

  /**
   * Atomic read-modify-write: `next` sees the stored value and returns the new one, or null to leave it alone. It runs
   * again if another writer got in between, so two transitions can never overwrite each other.
   */
  private async transition(
    tenantId: TenantId,
    userId: string,
    next: (stored: StoredPresence | null) => StoredPresence | null,
  ): Promise<StoredPresence | null> {
    const key = presenceKey(tenantId, userId);
    try {
      for (let i = 0; i < CAS_ATTEMPTS; i++) {
        const raw = await this.redis.get(key);
        const value = next(parseStoredPresence(raw));
        if (!value) return null;
        if ((await this.redis.eval(CAS_LUA, 1, key, raw ?? '', JSON.stringify(value), PRESENCE_TTL_SECONDS)) === 1) return value;
      }
    } catch (err) {
      throw new DependencyUnavailableError('redis', { cause: err });
    }
    return null;
  }

  private evictUser(tenantId: TenantId, userId: string): void {
    const cached = this.userInfoCache.get(acwTimerKey(tenantId, userId));
    this.userInfoCache.delete(acwTimerKey(tenantId, userId));
    if (cached?.sipUser) {
      const key = sipCacheKey(tenantId, cached.sipUser);
      if (this.sipOwners.get(key)?.userId === userId) this.sipOwners.delete(key);
    }
  }

  private async writePresence(tenantId: TenantId, userId: string, payload: StoredPresence): Promise<void> {
    try {
      await this.redis.set(presenceKey(tenantId, userId), JSON.stringify(payload), 'EX', PRESENCE_TTL_SECONDS);
    } catch (err) {
      throw new DependencyUnavailableError('redis', { cause: err });
    }
  }

  private cacheOwner(tenantId: TenantId, userId: string, extension: string | null, sipUser: string | null): void {
    if (this.userInfoCache.get(acwTimerKey(tenantId, userId))?.sipUser !== sipUser) this.evictUser(tenantId, userId);
    this.userInfoCache.set(acwTimerKey(tenantId, userId), { extension, sipUser });
    if (sipUser) {
      this.sipOwners.set(sipCacheKey(tenantId, sipUser), { userId, extension, sipUser });
    }
  }

  private clearAcwTimer(tenantId: TenantId, userId: string): void {
    const k = acwTimerKey(tenantId, userId);
    const existing = this.acwTimers.get(k);
    if (existing) {
      clearTimeout(existing);
      this.acwTimers.delete(k);
    }
  }

  private async handleCallEvent(ev: CallEvent): Promise<void> {
    if (ev.type === 'call.hungup') return this.removeLeg(ev.legId);
    if (!ev.sipUser || this.legIndex.has(ev.legId)) return;
    const key = sipCacheKey(ev.tenantId, ev.sipUser);
    this.legIndex.set(ev.legId, { key, tenantId: ev.tenantId, sipUser: ev.sipUser, node: ev.node });
    const set = this.activeLegsBySip.get(key) ?? new Set<string>();
    const first = set.size === 0;
    set.add(ev.legId);
    this.activeLegsBySip.set(key, set);
    if (first) await this.publishCallState(key, ev.tenantId, ev.sipUser, true);
  }

  private async removeLeg(legId: string): Promise<void> {
    const leg = this.legIndex.get(legId);
    if (!leg) return;
    this.legIndex.delete(legId);
    const set = this.activeLegsBySip.get(leg.key);
    set?.delete(legId);
    if (set && set.size > 0) return;
    this.activeLegsBySip.delete(leg.key);
    await this.publishCallState(leg.key, leg.tenantId, leg.sipUser, false);
  }

  private async publishCallState(key: string, tenantId: TenantId, sipUser: string, onCall: boolean): Promise<void> {
    const owner = this.sipOwners.get(key);
    if (!owner) return;
    const nowMs = Date.now();
    let stored: StoredPresence | null;
    try {
      stored = onCall
        ? parseStoredPresence(await this.redis.get(presenceKey(tenantId, owner.userId)))
        : ((await this.transition(tenantId, owner.userId, (s) => s && { ...s, idleSinceMs: nowMs })) ?? null);
    } catch {
      return; // Redis down: the next transition or a page load refreshes the roster.
    }
    const eff = resolveEffectivePresence(stored, nowMs);
    this.presenceEvents.publish({
      tenantId,
      message: {
        userId: owner.userId,
        extension: owner.extension,
        sipUser,
        status: eff.status,
        onCall,
        afterCallWorkUntil: eff.afterCallWorkUntil,
        updatedAt: new Date(nowMs).toISOString(),
      },
    });
  }
}
