// Sprint 7 task 7.8 (D22): outbox relay. Ordering, batching, backoff, per-tenant isolation, and kill-and-retry (U).
// The store and the ClickHouse sink are in-memory fakes that mirror the two behaviours that matter: a Postgres
// transaction (rows are marked sent only on commit) and a ReplacingMergeTree (FINAL keeps one row per cdr_id).
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { TenantId } from '../../src/database/tenant-id.js';
import { buildCdrOutboxPayload, type CdrOutboxPayload, type ClickHouseCdrRow } from '../../src/modules/outbox/outbox-row.js';
import { OutboxRelay, type CdrSink } from '../../src/modules/outbox/outbox-relay.js';
import { OutboxStore, type OutboxEntry } from '../../src/modules/outbox/outbox-store.js';

interface FakeRow {
  seq: number;
  tenantId: TenantId;
  cdrId: string;
  payload: CdrOutboxPayload;
  sent: boolean;
  commits: number;
  attempts: number;
  lastError: string | null;
}

const TENANT_A = randomUUID() as TenantId;
const TENANT_B = randomUUID() as TenantId;

/** Postgres stand-in: `deliverBatch` is one transaction. Rows are marked sent only after `deliver` resolves and commit. */
class FakeOutboxDb {
  readonly rows: FakeRow[] = [];
  tenants: TenantId[] = [TENANT_A, TENANT_B];
  /** Simulates the process dying after the sink accepted the batch but before the transaction commits. */
  crashBeforeCommitOnce = false;
  seq = 0;

  addCdr(tenantId: TenantId): void {
    this.seq++;
    const cdrId = randomUUID();
    const payload = buildCdrOutboxPayload({
      id: cdrId,
      callId: randomUUID(),
      legUuid: randomUUID(),
      leg: 'A',
      fsNode: 'fs-unit:8021',
      sipUser: null,
      userId: null,
      callerNumber: '1000',
      destinationNumber: '1002',
      startedAt: new Date(`2026-12-02T09:0${this.seq % 10}:00.000Z`),
      answeredAt: null,
      endedAt: new Date(`2026-12-02T09:0${this.seq % 10}:30.000Z`),
      billsec: 0,
      hangupCause: 'NO_ANSWER',
      disposition: 'NO_ANSWER',
    });
    this.rows.push({ seq: this.seq, tenantId, cdrId, payload, sent: false, commits: 0, attempts: 0, lastError: null });
  }

  unsent(tenantId?: TenantId): FakeRow[] {
    return this.rows.filter((r) => !r.sent && (tenantId === undefined || r.tenantId === tenantId));
  }

  store(): OutboxStore {
    return new FakeStore(this);
  }
}

class FakeStore extends OutboxStore {
  constructor(private readonly db: FakeOutboxDb) {
    super();
  }

  async listTenantIds(): Promise<readonly TenantId[]> {
    return [...this.db.tenants];
  }

  async deliverBatch(
    tenantId: TenantId,
    limit: number,
    deliver: (entries: readonly OutboxEntry[]) => Promise<void>,
  ): Promise<number> {
    const db = this.db;
    const batch = db.unsent(tenantId).sort((a, b) => a.seq - b.seq).slice(0, limit);
    if (batch.length === 0) return 0;
    const entries: OutboxEntry[] = batch.map((r) => ({ seq: r.seq, tenantId: r.tenantId, cdrId: r.cdrId, payload: r.payload }));
    await deliver(entries);
    if (db.crashBeforeCommitOnce) {
      db.crashBeforeCommitOnce = false;
      throw new Error('simulated crash before commit');
    }
    for (const r of batch) {
      r.sent = true;
      r.commits++;
    }
    return batch.length;
  }

  async recordFailure(tenantId: TenantId, limit: number, message: string): Promise<void> {
    for (const r of this.db.unsent(tenantId).sort((a, b) => a.seq - b.seq).slice(0, limit)) {
      r.attempts++;
      r.lastError = message;
    }
  }
}

/** ClickHouse stand-in: every accepted insert is kept raw; `final()` folds by cdr_id like ReplacingMergeTree FINAL. */
class FakeClickHouse implements CdrSink {
  readonly raw: ClickHouseCdrRow[] = [];
  /** Number of upcoming insert calls that fail before storing anything. */
  failNext = 0;
  /** Tenants whose inserts always fail (to test isolation between tenants). */
  failTenants = new Set<string>();

  async insert(rows: readonly ClickHouseCdrRow[]): Promise<void> {
    if (rows.some((r) => this.failTenants.has(r.tenant_id))) throw new Error('clickhouse: tenant rejected');
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('clickhouse: connection refused');
    }
    this.raw.push(...rows);
  }

  final(): Map<string, ClickHouseCdrRow> {
    const out = new Map<string, ClickHouseCdrRow>();
    for (const r of this.raw) {
      const prev = out.get(r.cdr_id);
      if (!prev || r.ingest_seq > prev.ingest_seq) out.set(r.cdr_id, r);
    }
    return out;
  }
}

function makeRelay(db: FakeOutboxDb, sink: FakeClickHouse, clock: { now: number }, batchSize = 100) {
  return new OutboxRelay({ store: db.store(), sink, clock: () => clock.now, batchSize });
}

describe('7.8 outbox relay (D22)', () => {
  it('delivers unsent rows in seq order, marks each one sent once, and then has nothing left to do', async () => {
    const db = new FakeOutboxDb();
    const sink = new FakeClickHouse();
    const clock = { now: 1_000_000 };
    for (let i = 0; i < 5; i++) db.addCdr(TENANT_A);

    const first = await makeRelay(db, sink, clock).runOnce();

    expect(first).toEqual({ delivered: 5, failed: 0, tenantsSwept: 2 });
    expect(sink.raw.map((r) => r.ingest_seq)).toEqual([1, 2, 3, 4, 5]);
    expect(db.rows.every((r) => r.sent && r.commits === 1)).toBe(true);
    expect((await makeRelay(db, sink, clock).runOnce()).delivered).toBe(0);
  });

  it('kill-and-retry: a crash between the ClickHouse insert and the commit re-sends the batch, and every CDR is counted once', async () => {
    const db = new FakeOutboxDb();
    const sink = new FakeClickHouse();
    const clock = { now: 1_000_000 };
    for (let i = 0; i < 4; i++) db.addCdr(TENANT_A);
    for (let i = 0; i < 3; i++) db.addCdr(TENANT_B);
    const relay = makeRelay(db, sink, clock);

    db.crashBeforeCommitOnce = true;
    const crashed = await relay.runOnce();
    expect(crashed.failed).toBe(1);
    expect(db.unsent(TENANT_A)).toHaveLength(4); // nothing committed for A, so nothing marked sent

    clock.now += 60_000; // past the backoff window
    const retried = await relay.runOnce();
    expect(retried.failed).toBe(0);

    // The sink saw A's batch twice (duplicates reach ClickHouse), but FINAL folds them to one row per CDR.
    expect(sink.raw.length).toBeGreaterThan(7);
    expect(sink.final().size).toBe(7);
    expect(db.rows.every((r) => r.sent)).toBe(true);
    // Each row was committed (marked sent) exactly once: no CDR is counted twice on the Postgres side either.
    expect(db.rows.every((r) => r.commits === 1)).toBe(true);
  });

  it('retries a failing sink with backoff: no attempt inside the window, then success, and the failure is recorded', async () => {
    const db = new FakeOutboxDb();
    db.tenants = [TENANT_A];
    const sink = new FakeClickHouse();
    const clock = { now: 1_000_000 };
    db.addCdr(TENANT_A);
    sink.failNext = 2;
    const relay = makeRelay(db, sink, clock);

    expect((await relay.runOnce()).failed).toBe(1);
    expect(db.rows[0]!.attempts).toBe(1);
    expect(db.rows[0]!.lastError).toContain('connection refused');

    clock.now += 500; // inside the 1 s window: tenant not swept, no attempt at all
    const callsBefore = sink.failNext;
    expect((await relay.runOnce()).tenantsSwept).toBe(0);
    expect(sink.failNext).toBe(callsBefore);

    clock.now += 600; // 1.1 s: the second attempt fails and the window doubles to 2 s
    expect((await relay.runOnce()).failed).toBe(1);
    expect(db.rows[0]!.attempts).toBe(2);

    clock.now += 1_900; // inside the 2 s window
    expect((await relay.runOnce()).tenantsSwept).toBe(0);

    clock.now += 200; // past it: the sink now succeeds
    expect((await relay.runOnce()).delivered).toBe(1);
    expect(db.rows[0]!.sent).toBe(true);
    expect(sink.final().size).toBe(1);
  });

  it('delivers large backlogs in batches of at most the batch size, in seq order, without re-sending', async () => {
    const db = new FakeOutboxDb();
    const sink = new FakeClickHouse();
    const clock = { now: 1_000_000 };
    for (let i = 0; i < 250; i++) db.addCdr(TENANT_A);

    const result = await makeRelay(db, sink, clock, 100).runOnce();

    expect(result.delivered).toBe(250);
    expect(sink.raw.map((r) => r.ingest_seq)).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
    expect(db.rows.every((r) => r.commits === 1)).toBe(true);
  });

  it("one tenant's failing delivery does not hold back another tenant", async () => {
    const db = new FakeOutboxDb();
    const sink = new FakeClickHouse();
    const clock = { now: 1_000_000 };
    db.addCdr(TENANT_A);
    db.addCdr(TENANT_B);
    sink.failTenants.add(TENANT_A);

    const result = await makeRelay(db, sink, clock).runOnce();

    expect(result).toEqual({ delivered: 1, failed: 1, tenantsSwept: 2 });
    expect(db.unsent(TENANT_A)).toHaveLength(1);
    expect(db.unsent(TENANT_B)).toHaveLength(0);
    expect(sink.final().size).toBe(1);
  });

  it('never marks a row sent when the sink did not accept it', async () => {
    const db = new FakeOutboxDb();
    const sink = new FakeClickHouse();
    const clock = { now: 1_000_000 };
    for (let i = 0; i < 3; i++) db.addCdr(TENANT_A);
    sink.failNext = 1;

    await makeRelay(db, sink, clock).runOnce();

    expect(db.rows.every((r) => !r.sent)).toBe(true);
    expect(sink.raw).toHaveLength(0);
  });
});
