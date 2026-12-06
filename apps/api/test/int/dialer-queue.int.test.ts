// Sprint 8 task 8.3 — the Redis power-dialer queue (`dialer_pop_due`). Real Redis, as the `azid_api` ACL user.
// Every key this file writes is keyed by a random tenant id and deleted in `afterEach`, because the same Redis
// serves the dev Kamailio. CONTRACT (QA, Sprint 8): see apps/api/src/modules/dialer/dialer-queue.ts.
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DialerQueue } from '../../src/modules/dialer/dialer-queue.js';
import { parseTenantId, type TenantId } from '../../src/database/tenant-id.js';
import { REDIS_URL, describeRedis } from '../helpers/env.js';

const LEASE_MS = 30 * 60 * 1000;

describeRedis('8.3 Redis dialer queue (dialer_pop_due, due-only, atomic, leased)', () => {
  let clients: Redis[] = [];
  let tenant: TenantId;
  let campaign: string;
  let queue: DialerQueue;
  const createdKeys = new Set<string>();

  const client = (): Redis => {
    // Same client options as the API (redis.module.ts): no INFO ready check, which the ACL user may not run.
    const c = new Redis(REDIS_URL, { enableReadyCheck: false, maxRetriesPerRequest: 1 });
    clients.push(c);
    return c;
  };
  const keyOf = (suffix = ''): string => {
    const k = `dialer:${tenant}:${campaign}${suffix}`;
    createdKeys.add(k);
    return k;
  };

  beforeEach(() => {
    tenant = parseTenantId(randomUUID());
    campaign = randomUUID();
    queue = new DialerQueue(client());
  });

  afterEach(async () => {
    for (const k of createdKeys) await queue['redis'].del(k).catch(() => undefined);
    createdKeys.clear();
    await queue['redis'].srem('dialer:campaigns', `${tenant}:${campaign}`).catch(() => undefined);
    for (const c of clients) await c.quit().catch(() => undefined);
    clients = [];
  });

  it('pops only contacts that are due, earliest first, and never a callback scheduled for later', async () => {
    const now = Date.now();
    await queue.setState(tenant, campaign, 'RUNNING');
    await queue.enqueue(tenant, campaign, [
      { contactId: 'contact-a', dueAtMs: now - 2000 },
      { contactId: 'contact-b', dueAtMs: now - 1000 },
      { contactId: 'contact-later', dueAtMs: now + 60_000 },
    ]);

    expect(await queue.popDue(tenant, campaign, now, LEASE_MS)).toBe('contact-a');
    expect(await queue.popDue(tenant, campaign, now, LEASE_MS)).toBe('contact-b');
    expect(await queue.popDue(tenant, campaign, now, LEASE_MS)).toBeNull();
    // The later callback is still queued, untouched.
    expect(await queue.counts(tenant, campaign)).toEqual({ queued: 1, inFlight: 2 });
    expect(await client().zscore(keyOf(), 'contact-later')).toBe(String(now + 60_000));
  });

  it('two concurrent workers never receive the same contact', async () => {
    const now = Date.now();
    await queue.setState(tenant, campaign, 'RUNNING');
    const contacts = Array.from({ length: 40 }, (_, i) => ({ contactId: `c-${i}`, dueAtMs: now - 1000 + i }));
    await queue.enqueue(tenant, campaign, contacts);

    const workerA = new DialerQueue(client());
    const workerB = new DialerQueue(client());
    // 2 x 30 pops race against each other on the same sorted set.
    const pops = await Promise.all(
      Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? workerA : workerB).popDue(tenant, campaign, now, LEASE_MS)),
    );
    const got = pops.filter((p): p is string => p !== null);

    expect(new Set(got).size).toBe(got.length);
    expect(got).toHaveLength(40);
    expect(new Set(got)).toEqual(new Set(contacts.map((c) => c.contactId)));
  });

  it('a popped contact holds a lease: it cannot be popped again until the lease expires and is reaped', async () => {
    const now = Date.now();
    await queue.setState(tenant, campaign, 'RUNNING');
    await queue.enqueue(tenant, campaign, [{ contactId: 'lead-1', dueAtMs: now - 1 }]);

    expect(await queue.popDue(tenant, campaign, now, LEASE_MS)).toBe('lead-1');
    expect(await queue.popDue(tenant, campaign, now + 1, LEASE_MS)).toBeNull();
    expect(await client().zscore(keyOf(':inflight'), 'lead-1')).toBe(String(now + LEASE_MS));

    expect(await queue.reapExpired(tenant, campaign, now + LEASE_MS - 1)).toBe(0);
    expect(await queue.reapExpired(tenant, campaign, now + LEASE_MS + 1)).toBe(1);
    expect(await queue.popDue(tenant, campaign, now + LEASE_MS + 2, LEASE_MS)).toBe('lead-1');
  });

  it('complete removes the lease without requeueing the contact', async () => {
    const now = Date.now();
    await queue.setState(tenant, campaign, 'RUNNING');
    await queue.enqueue(tenant, campaign, [{ contactId: 'lead-2', dueAtMs: now - 1 }]);
    await queue.popDue(tenant, campaign, now, LEASE_MS);

    await queue.complete(tenant, campaign, 'lead-2');
    expect(await queue.counts(tenant, campaign)).toEqual({ queued: 0, inFlight: 0 });
    expect(await queue.popDue(tenant, campaign, now + LEASE_MS, LEASE_MS)).toBeNull();
  });

  it('a callback re-enters the same queue at its new score and leaves the lease', async () => {
    const now = Date.now();
    await queue.setState(tenant, campaign, 'RUNNING');
    await queue.enqueue(tenant, campaign, [{ contactId: 'lead-3', dueAtMs: now - 1 }]);
    await queue.popDue(tenant, campaign, now, LEASE_MS);

    await queue.schedule(tenant, campaign, 'lead-3', now + 5000);
    expect(await queue.counts(tenant, campaign)).toEqual({ queued: 1, inFlight: 0 });
    expect(await queue.popDue(tenant, campaign, now + 4999, LEASE_MS)).toBeNull();
    expect(await queue.popDue(tenant, campaign, now + 5000, LEASE_MS)).toBe('lead-3');
  });

  it('dials nothing unless the campaign state is RUNNING (missing, PAUSED and STOPPED all refuse)', async () => {
    const now = Date.now();
    await queue.enqueue(tenant, campaign, [{ contactId: 'lead-4', dueAtMs: now - 1 }]);

    expect(await queue.getState(tenant, campaign)).toBe('IDLE');
    expect(await queue.popDue(tenant, campaign, now, LEASE_MS)).toBeNull();

    await queue.setState(tenant, campaign, 'PAUSED');
    expect(await queue.popDue(tenant, campaign, now, LEASE_MS)).toBeNull();

    await queue.setState(tenant, campaign, 'STOPPED');
    expect(await queue.popDue(tenant, campaign, now, LEASE_MS)).toBeNull();
    expect(await queue.counts(tenant, campaign)).toEqual({ queued: 1, inFlight: 0 });

    await queue.setState(tenant, campaign, 'RUNNING');
    expect(await queue.popDue(tenant, campaign, now, LEASE_MS)).toBe('lead-4');
  });

  it('enqueue keeps the first score of a contact that is already queued (ZADD NX, upload order)', async () => {
    await queue.enqueue(tenant, campaign, [{ contactId: 'lead-5', dueAtMs: 100 }]);
    expect(await queue.enqueue(tenant, campaign, [{ contactId: 'lead-5', dueAtMs: 500 }])).toBe(0);
    expect(await client().zscore(keyOf(), 'lead-5')).toBe('100');
  });

  it('renewLease extends the lease of an in-flight contact, and does nothing for a completed one', async () => {
    const now = Date.now();
    await queue.setState(tenant, campaign, 'RUNNING');
    await queue.enqueue(tenant, campaign, [{ contactId: 'lead-6', dueAtMs: now - 1 }]);
    await queue.popDue(tenant, campaign, now, LEASE_MS);

    await queue.renewLease(tenant, campaign, 'lead-6', now + 1000, LEASE_MS);
    expect(await client().zscore(keyOf(':inflight'), 'lead-6')).toBe(String(now + 1000 + LEASE_MS));

    await queue.complete(tenant, campaign, 'lead-6');
    await queue.renewLease(tenant, campaign, 'lead-6', now + 2000, LEASE_MS);
    expect(await client().zscore(keyOf(':inflight'), 'lead-6')).toBeNull();
  });

  it('keeps the per-agent session record (phase, countdown, current contact) and the campaign registry', async () => {
    const agent = randomUUID();
    createdKeys.add(`dialer:${tenant}:${campaign}:session:${agent}`);
    await queue.setSession(tenant, campaign, agent, { phase: 'COUNTDOWN', nextDialAtMs: 12345, contactId: 'lead-7', callId: null });
    expect(await queue.getSession(tenant, campaign, agent)).toEqual({
      phase: 'COUNTDOWN',
      nextDialAtMs: 12345,
      contactId: 'lead-7',
      callId: null,
    });
    await queue.clearSession(tenant, campaign, agent);
    expect(await queue.getSession(tenant, campaign, agent)).toBeNull();

    await queue.registerCampaign(tenant, campaign);
    expect(await queue.listCampaigns()).toContainEqual({ tenantId: tenant, campaignId: campaign });
  });
});
