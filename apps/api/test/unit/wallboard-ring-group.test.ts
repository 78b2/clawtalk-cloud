// Sprint 7 (7.2): a call sent to a ring group is counted exactly once on the wallboard: once when it is answered (at the
// answer, not at the hang-up) and once when it is missed. The real FlowExecutorService ring-group path drives the
// WallboardService over an in-memory Redis, on a fake clock (Date only; timers are real).
import { randomUUID } from 'node:crypto';
import { RingStrategy, type CallFlowDocument } from '@azidtalk/shared-types';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallEventSource } from '../../src/common/contracts/index.js';
import type { PrismaService } from '../../src/database/prisma.service.js';
import type { TenantId } from '../../src/database/tenant-id.js';
import type { EslChannelSession } from '../../src/modules/routing/outbound-esl-session.js';
import { FlowExecutorService } from '../../src/modules/routing/flow-executor.service.js';
import type { PresenceService } from '../../src/modules/presence/presence.service.js';
import { WallboardService } from '../../src/modules/wallboard/wallboard.service.js';

const TENANT = randomUUID() as TenantId;
const TENANT_SLUG = 'devtest';
const GROUP_ID = randomUUID();
const USER_ID = randomUUID();
const T0 = Date.parse('2026-12-03T10:00:00Z');

/** Just enough Redis for WallboardService: sorted sets, hashes, expiry and MULTI pipelines. */
class FakeRedis {
  private readonly zsets = new Map<string, Map<string, number>>();
  private readonly hashes = new Map<string, Map<string, string>>();

  private zset(key: string): Map<string, number> {
    let z = this.zsets.get(key);
    if (!z) this.zsets.set(key, (z = new Map()));
    return z;
  }
  private hash(key: string): Map<string, string> {
    let h = this.hashes.get(key);
    if (!h) this.hashes.set(key, (h = new Map()));
    return h;
  }

  zadd(key: string, score: number, member: string): number {
    this.zset(key).set(member, score);
    return 1;
  }
  zrem(key: string, member: string): number {
    return this.zset(key).delete(member) ? 1 : 0;
  }
  expire(): number {
    return 1;
  }
  zremrangebyscore(key: string, min: number, max: number): number {
    let removed = 0;
    for (const [m, s] of this.zset(key)) {
      if (s >= min && s <= max) {
        this.zset(key).delete(m);
        removed++;
      }
    }
    return removed;
  }
  zrange(key: string): string[] {
    const flat: string[] = [];
    for (const [m, s] of [...this.zset(key).entries()].sort((a, b) => a[1] - b[1])) flat.push(m, String(s));
    return flat;
  }
  hincrby(key: string, field: string, by: number): number {
    const next = Number(this.hash(key).get(field) ?? 0) + by;
    this.hash(key).set(field, String(next));
    return next;
  }
  hgetall(key: string): Record<string, string> {
    return Object.fromEntries(this.hash(key).entries());
  }

  multi() {
    const ops: Array<() => unknown> = [];
    const pipe = {
      zremrangebyscore: (...a: [string, number, number]) => (ops.push(() => this.zremrangebyscore(...a)), pipe),
      zrange: (key: string) => (ops.push(() => this.zrange(key)), pipe),
      hgetall: (key: string) => (ops.push(() => this.hgetall(key)), pipe),
      hincrby: (key: string, field: string, by: number) => (ops.push(() => this.hincrby(key, field, by)), pipe),
      expire: () => (ops.push(() => 1), pipe),
      exec: async () => ops.map((op) => [null, op()]),
    };
    return pipe;
  }
}

const group = {
  id: GROUP_ID,
  strategy: RingStrategy.RING_ALL,
  ringTimeoutSec: 20,
  slaSeconds: 20,
  acwSeconds: 0,
  members: [
    { priority: 1, user: { id: USER_ID, status: 'ACTIVE', extension: { extensionNumber: '1001', sipUser: 'devtest-1001', enabled: true } } },
  ],
};

const doc = {
  entryNodeId: 'entry',
  nodes: [
    { id: 'entry', type: 'ENTRY', position: { x: 0, y: 0 }, data: { recordCalls: false } },
    { id: 'ring', type: 'RING_GROUP', position: { x: 0, y: 0 }, data: { ringGroupId: GROUP_ID } },
  ],
  edges: [{ id: 'e1', source: 'entry', target: 'ring', condition: 'default' }],
} as unknown as CallFlowDocument;

interface Bridge {
  (dialString: string, opts?: { onAnswered?: (atMs: number) => void }): Promise<{
    answeredAtMs: number | null;
    answered: boolean;
    answeredSipUser: string | null;
  }>;
}

function sessionWith(callUuid: string, bridge: Bridge): EslChannelSession {
  return { info: { callUuid }, hungUp: false, playback: async () => undefined, hangup: async () => undefined, bridge } as unknown as EslChannelSession;
}

function executorWith(redis: FakeRedis) {
  const prisma = {
    withTenant: async (_t: TenantId, fn: (tx: unknown) => Promise<unknown>) => fn({ ringGroup: { findUnique: async () => group } }),
  };
  const presence = { orderRingGroupCandidates: async (_t: TenantId, _g: string, _s: string, members: unknown[]) => members };
  const wallboard = new WallboardService(redis as unknown as Redis);
  const executor = new FlowExecutorService(
    prisma as unknown as PrismaService,
    presence as unknown as PresenceService,
    {} as never,
    {} as never,
    { events$: { subscribe: () => ({ unsubscribe: () => undefined }) } } as unknown as CallEventSource,
    wallboard,
    { assertCanPlaceOutbound: async () => undefined } as never,
    { consume: async () => ({ allowed: true }) } as never,
  );
  return { executor, wallboard };
}

/** Lets the fire-and-forget wallboard writes finish before the numbers are read. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('wallboard counts a ring-group call once (Sprint 7 7.2, fake clock)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('an answered call is counted once, at the answer, with its wait; it is not counted again when the call ends', async () => {
    const redis = new FakeRedis();
    const { executor, wallboard } = executorWith(redis);
    const bridge: Bridge = async (_dial, opts) => {
      // Ringing: the call is waiting, and the wallboard shows it live.
      const ringing = await wallboard.metrics(TENANT, new Date());
      expect(ringing).toMatchObject({ waitingNow: 1, offeredToday: 0 });

      // The far end answers 12 s after the call was queued. The executor is told at the answer...
      vi.setSystemTime(T0 + 12_000);
      opts?.onAnswered?.(Date.now());
      // ...and the bridge returns later, when the call ends, reporting the same answer.
      vi.setSystemTime(T0 + 300_000);
      return { answeredAtMs: T0 + 12_000, answered: true, answeredSipUser: null };
    };

    const handedOver = await executor.executeFlowDocument({
      session: sessionWith(randomUUID(), bridge),
      tenantId: TENANT,
      tenantSlug: TENANT_SLUG,
      dialedNumber: '9001',
      doc,
    });
    await settle();

    expect(handedOver).toBe(true);
    const m = await wallboard.metrics(TENANT, new Date());
    expect(m).toMatchObject({
      waitingNow: 0,
      offeredToday: 1,
      answeredToday: 1,
      unansweredToday: 0,
      abandonedToday: 0,
      avgWaitSec: 12,
      slaPct: 100,
    });
  });

  it('a missed call (rang, nobody answered, caller stayed) is counted once as unanswered, and is no longer waiting', async () => {
    const redis = new FakeRedis();
    const { executor, wallboard } = executorWith(redis);
    const bridge: Bridge = async () => {
      vi.setSystemTime(T0 + 20_000);
      return { answeredAtMs: null, answered: false, answeredSipUser: null };
    };

    const handedOver = await executor.executeFlowDocument({
      session: sessionWith(randomUUID(), bridge),
      tenantId: TENANT,
      tenantSlug: TENANT_SLUG,
      dialedNumber: '9001',
      doc,
    });
    await settle();

    expect(handedOver).toBe(false);
    const m = await wallboard.metrics(TENANT, new Date());
    expect(m).toMatchObject({
      waitingNow: 0,
      offeredToday: 1,
      answeredToday: 0,
      unansweredToday: 1,
      abandonedToday: 0,
      avgWaitSec: null,
      slaPct: 0,
    });
  });

  it('two calls, one answered and one missed, make two offered calls with one answered and one unanswered', async () => {
    const redis = new FakeRedis();
    const { executor, wallboard } = executorWith(redis);
    const answer: Bridge = async (_dial, opts) => {
      vi.setSystemTime(T0 + 5_000);
      opts?.onAnswered?.(Date.now());
      return { answeredAtMs: T0 + 5_000, answered: true, answeredSipUser: null };
    };
    const miss: Bridge = async () => ({ answeredAtMs: null, answered: false, answeredSipUser: null });

    await executor.executeFlowDocument({ session: sessionWith(randomUUID(), answer), tenantId: TENANT, tenantSlug: TENANT_SLUG, dialedNumber: '9001', doc });
    await settle();
    vi.setSystemTime(T0 + 60_000);
    await executor.executeFlowDocument({ session: sessionWith(randomUUID(), miss), tenantId: TENANT, tenantSlug: TENANT_SLUG, dialedNumber: '9001', doc });
    await settle();

    const m = await wallboard.metrics(TENANT, new Date());
    expect(m).toMatchObject({ offeredToday: 2, answeredToday: 1, unansweredToday: 1, waitingNow: 0, slaPct: 50 });
  });
});
