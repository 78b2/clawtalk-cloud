// Sprint 9 NumbersInventoryService against a fake transaction that rolls back like forCurrentTenant(). The real
// database path (RLS, unique index, audit table) is covered by test/int/numbers-inventory.int.test.ts.
import { randomUUID } from 'node:crypto';
import type { HttpException } from '@nestjs/common';
import type { InventoryNumber } from '@azidtalk/shared-types';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmationTokens, MemoryOrderTokenStore } from '../../src/modules/numbers/confirmation-tokens.js';
import { InMemoryNumberProvider } from '../../src/modules/numbers/in-memory-number-provider.js';
import { NumbersInventoryService } from '../../src/modules/numbers/numbers-inventory.service.js';
import { NumberNotOwnedError, NumberProviderUnavailableError } from '../../src/modules/numbers/number-provider.port.js';

const price = { amount: '1.00', currency: 'USD' };
const free = { amount: '0.00', currency: 'USD' };
const number = (numberE164: string): InventoryNumber => ({
  numberE164,
  countryCode: 'US',
  areaCode: '555',
  locality: null,
  numberType: 'LOCAL',
  monthlyPrice: price,
  setupPrice: free,
});

interface Row {
  id: string;
  tenantId: string;
  tenantSlug: string;
  number: string;
  callFlowId: string | null;
  enabled: boolean;
  label: string | null;
  createdAt: Date;
  updatedAt: Date;
  callFlow: null;
}

function uniqueError() {
  return Object.assign(new Error('Unique constraint failed on the fields: (`number`)'), { code: 'P2002' });
}

/** Fake of the Prisma calls the service makes; `forCurrentTenant` restores the rows when the callback throws. */
function fakeDb(opts: { initial?: Partial<Row>[]; failAudit?: boolean } = {}) {
  let rows: Row[] = (opts.initial ?? []).map((r) => ({
    id: randomUUID(),
    tenantId: randomUUID(),
    tenantSlug: 'tenanta',
    number: '+15550199',
    callFlowId: null,
    enabled: true,
    label: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    callFlow: null,
    ...r,
  }));
  const audits: unknown[][] = [];
  /** `campaigns.caller_did_id` values: a DID used as caller ID by any campaign of the tenant (Sprint 8). */
  const campaignCallerDids: string[] = [];
  const tx = {
    tenant: { findUniqueOrThrow: vi.fn(async () => ({ slug: 'tenanta' })) },
    /** Parameterised raw SQL: `SELECT count(*) ... FROM campaigns WHERE caller_did_id = ${id}`. */
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => [
      { n: campaignCallerDids.filter((id) => id === values[0]).length },
    ]),
    didNumber: {
      create: vi.fn(async ({ data }: { data: Partial<Row> }) => {
        if (rows.some((r) => r.number === data.number)) throw uniqueError();
        const row: Row = {
          id: randomUUID(),
          callFlowId: null,
          enabled: true,
          label: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          callFlow: null,
          ...data,
        } as Row;
        rows.push(row);
        return row;
      }),
      findUnique: vi.fn(async ({ where: { id } }: { where: { id: string } }) => rows.find((r) => r.id === id) ?? null),
      deleteMany: vi.fn(async ({ where: { id } }: { where: { id: string } }) => {
        const before = rows.length;
        rows = rows.filter((r) => r.id !== id);
        return { count: before - rows.length };
      }),
    },
    // The audit trail is written through Prisma (AuditService): the row is [tenant, action, number, actor].
    auditEvent: {
      create: vi.fn(async ({ data }: { data: { tenantId: string; action: string; entityId: string; actorUserId: string } }) => {
        if (opts.failAudit) throw new Error('audit table unavailable');
        audits.push([data.tenantId, data.action, data.entityId, data.actorUserId]);
        return data;
      }),
    },
    $executeRaw: vi.fn(async () => 1),
  };
  const prisma = {
    forCurrentTenant: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
      const snapshot = rows.slice();
      try {
        return await fn(tx);
      } catch (err) {
        rows = snapshot;
        throw err;
      }
    }),
  };
  return { prisma, tx, audits, campaignCallerDids, rows: () => rows };
}

function harness(opts: { seed?: InventoryNumber[]; db?: Parameters<typeof fakeDb>[0] } = {}) {
  let now = 1_800_000_000_000;
  const clock = () => now;
  const provider = new InMemoryNumberProvider(opts.seed ?? [number('+15550100'), number('+15550101')]);
  const tokens = new ConfirmationTokens(new MemoryOrderTokenStore(clock), clock);
  const db = fakeDb(opts.db);
  const service = new NumbersInventoryService(db.prisma as never, provider, tokens, { assertNumberAvailable: async () => undefined } as never);
  return { service, provider, tokens, db, advance: (ms: number) => (now += ms), at: () => now };
}

const tenant = () => randomUUID();
const actor = () => randomUUID();

/** The HTTP status and the `{ error }` code carried by a Nest HttpException (or a rejection that is not one). */
async function failure(p: Promise<unknown>): Promise<{ status: number; error: string | undefined }> {
  try {
    await p;
  } catch (err) {
    const e = err as HttpException;
    const body = typeof e.getResponse === 'function' ? (e.getResponse() as { error?: string }) : {};
    return { status: typeof e.getStatus === 'function' ? e.getStatus() : 500, error: body.error };
  }
  throw new Error('expected the call to fail, but it resolved');
}

describe('NumbersInventoryService (Sprint 9)', () => {
  it('preview returns the carrier price and a token that expires five minutes after issue', async () => {
    const { service, at } = harness();
    const t = tenant();
    const issuedAt = at();
    const res = await service.preview(t, { numberE164: '+15550100' });
    expect(res.numberE164).toBe('+15550100');
    expect(res.monthlyPrice).toEqual(price);
    expect(res.confirmationToken.length).toBeGreaterThanOrEqual(43);
    expect(Date.parse(res.expiresAt) - issuedAt).toBe(300_000);
  });

  it('preview of a number the carrier cannot quote is 404 and issues no token', async () => {
    const { service } = harness();
    expect(await failure(service.preview(tenant(), { numberE164: '+15559999999' }))).toEqual({ status: 404, error: 'number_not_available' });
  });

  it('preview refuses a malformed E.164 number with 400', async () => {
    const { service } = harness();
    expect(await failure(service.preview(tenant(), { numberE164: '555-0100' }))).toEqual({ status: 400, error: 'bad_request' });
  });

  it('order without a token is refused with 403 confirmation_required and never reaches the carrier', async () => {
    const { service, provider } = harness();
    const order = vi.spyOn(provider, 'order');
    expect(await failure(service.order(tenant(), actor(), { numberE164: '+15550100' }))).toEqual({
      status: 403,
      error: 'confirmation_required',
    });
    expect(order).not.toHaveBeenCalled();
  });

  it('order with a preview token assigns the number to the caller tenant and writes an ASSIGN audit row', async () => {
    const { service, provider, db } = harness();
    const t = tenant();
    const u = actor();
    const { confirmationToken } = await service.preview(t, { numberE164: '+15550100' });
    const did = await service.order(t, u, { numberE164: '+15550100', confirmationToken });
    expect(did).toMatchObject({ number: '+15550100', enabled: true });
    expect(db.rows()).toHaveLength(1);
    expect(db.rows()[0]!.tenantId).toBe(t);
    expect(db.rows()[0]!.tenantSlug).toBe('tenanta');
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toEqual([t, 'DID_ORDERED', expect.any(String), u]);
    expect((await provider.listOwned()).map((n) => n.numberE164)).toEqual(['+15550100']);
  });

  it('a preview token cannot be replayed: the second order is refused and buys nothing more', async () => {
    const { service, provider } = harness();
    const t = tenant();
    const order = vi.spyOn(provider, 'order');
    const { confirmationToken } = await service.preview(t, { numberE164: '+15550100' });
    await service.order(t, actor(), { numberE164: '+15550100', confirmationToken });
    expect(await failure(service.order(t, actor(), { numberE164: '+15550100', confirmationToken }))).toEqual({
      status: 403,
      error: 'confirmation_invalid',
    });
    expect(order).toHaveBeenCalledTimes(1);
  });

  it('a token for one number cannot buy another number', async () => {
    const { service, provider } = harness();
    const t = tenant();
    const order = vi.spyOn(provider, 'order');
    const { confirmationToken } = await service.preview(t, { numberE164: '+15550100' });
    expect(await failure(service.order(t, actor(), { numberE164: '+15550101', confirmationToken }))).toEqual({
      status: 403,
      error: 'confirmation_invalid',
    });
    expect(order).not.toHaveBeenCalled();
  });

  it('an expired token is refused with 403 and the carrier is not called', async () => {
    const { service, provider, advance } = harness();
    const t = tenant();
    const order = vi.spyOn(provider, 'order');
    const { confirmationToken } = await service.preview(t, { numberE164: '+15550100' });
    advance(300_000);
    expect(await failure(service.order(t, actor(), { numberE164: '+15550100', confirmationToken }))).toEqual({
      status: 403,
      error: 'confirmation_invalid',
    });
    expect(order).not.toHaveBeenCalled();
  });

  it('a duplicate order of a number this tenant already has is refused before any carrier call, with 409', async () => {
    const t = tenant();
    const { service, provider, tokens } = harness({ db: { initial: [{ tenantId: t, number: '+15550100' }] } });
    const order = vi.spyOn(provider, 'order');
    const { token } = await tokens.issue(t, '+15550100');
    expect(await failure(service.order(t, actor(), { numberE164: '+15550100', confirmationToken: token }))).toEqual({
      status: 409,
      error: 'number_taken',
    });
    expect(order).not.toHaveBeenCalled();
  });

  it('a number already assigned to another tenant is refused with 409 and nothing changes', async () => {
    const other = tenant();
    const { service, provider, tokens, db } = harness({ db: { initial: [{ tenantId: other, number: '+15550100' }] } });
    const order = vi.spyOn(provider, 'order');
    const t = tenant();
    const { token } = await tokens.issue(t, '+15550100');
    expect(await failure(service.order(t, actor(), { numberE164: '+15550100', confirmationToken: token }))).toEqual({
      status: 409,
      error: 'number_taken',
    });
    expect(order).not.toHaveBeenCalled();
    expect(db.rows().map((r) => r.tenantId)).toEqual([other]);
  });

  it('a carrier that refuses the number rolls the assignment back and answers 409 number_unavailable', async () => {
    const { service, db, tokens } = harness();
    const t = tenant();
    const { token } = await tokens.issue(t, '+15559999999');
    expect(await failure(service.order(t, actor(), { numberE164: '+15559999999', confirmationToken: token }))).toEqual({
      status: 409,
      error: 'number_unavailable',
    });
    expect(db.rows()).toEqual([]);
    expect(db.audits).toEqual([]);
  });

  it('a carrier outage answers 503 and rolls the assignment back', async () => {
    const { service, provider, db, tokens } = harness();
    const t = tenant();
    vi.spyOn(provider, 'order').mockRejectedValueOnce(new NumberProviderUnavailableError());
    const { token } = await tokens.issue(t, '+15550100');
    expect(await failure(service.order(t, actor(), { numberE164: '+15550100', confirmationToken: token }))).toEqual({
      status: 503,
      error: 'provider_unavailable',
    });
    expect(db.rows()).toEqual([]);
  });

  it('if the audit write fails after the purchase, the number is released at the carrier and the assignment rolls back', async () => {
    const { service, provider, db } = harness({ db: { failAudit: true } });
    const t = tenant();
    const release = vi.spyOn(provider, 'release');
    const { confirmationToken } = await service.preview(t, { numberE164: '+15550100' });
    await expect(service.order(t, actor(), { numberE164: '+15550100', confirmationToken })).rejects.toThrow('audit table unavailable');
    expect(release).toHaveBeenCalledWith('+15550100');
    expect(await provider.listOwned()).toEqual([]);
    expect(db.rows()).toEqual([]);
  });

  it('release refuses a number that a call flow still uses (409 number_in_use) and the carrier keeps it', async () => {
    const t = tenant();
    const { service, provider, db } = harness({ db: { initial: [{ tenantId: t, number: '+15550100', callFlowId: randomUUID() }] } });
    await provider.order('+15550100');
    const id = db.rows()[0]!.id;
    expect(await failure(service.release(t, actor(), id))).toEqual({ status: 409, error: 'number_in_use' });
    expect((await provider.listOwned()).map((n) => n.numberE164)).toEqual(['+15550100']);
    expect(db.rows()).toHaveLength(1);
  });

  it('release refuses a number used as a campaign caller ID (409 number_in_use), whatever the campaign status', async () => {
    const t = tenant();
    const { service, provider, db } = harness({ db: { initial: [{ tenantId: t, number: '+15550100' }] } });
    await provider.order('+15550100');
    const id = db.rows()[0]!.id;
    db.campaignCallerDids.push(id);
    expect(await failure(service.release(t, actor(), id))).toEqual({ status: 409, error: 'number_in_use' });
    expect((await provider.listOwned()).map((n) => n.numberE164)).toEqual(['+15550100']);
    expect(db.rows()).toHaveLength(1);
  });

  it('release of an unused number deletes the assignment, returns it to the carrier and writes a RELEASE audit row', async () => {
    const t = tenant();
    const u = actor();
    const { service, provider, db } = harness({ db: { initial: [{ tenantId: t, number: '+15550100' }] } });
    await provider.order('+15550100');
    const id = db.rows()[0]!.id;
    await expect(service.release(t, u, id)).resolves.toBeUndefined();
    expect(db.rows()).toEqual([]);
    expect(await provider.listOwned()).toEqual([]);
    expect(db.audits).toEqual([[t, 'DID_RELEASED', expect.any(String), u]]);
  });

  it('release of an id this tenant cannot see (unknown or another tenant) answers 404 and changes nothing', async () => {
    const { service, provider } = harness();
    await provider.order('+15550100');
    expect(await failure(service.release(tenant(), actor(), randomUUID()))).toEqual({ status: 404, error: 'not_found' });
    expect((await provider.listOwned()).map((n) => n.numberE164)).toEqual(['+15550100']);
  });

  it('release of a number the carrier no longer owns still clears the assignment (idempotent)', async () => {
    const t = tenant();
    const { service, provider, db } = harness({ db: { initial: [{ tenantId: t, number: '+15550100' }] } });
    vi.spyOn(provider, 'release').mockRejectedValueOnce(new NumberNotOwnedError('+15550100'));
    await service.release(t, actor(), db.rows()[0]!.id);
    expect(db.rows()).toEqual([]);
  });

  it('search normalises the country code and refuses an area code combined with a prefix', async () => {
    const { service } = harness();
    const found = await service.search({ countryCode: 'us', areaCode: '555', limit: 10 });
    expect(found.map((n) => n.numberE164).sort()).toEqual(['+15550100', '+15550101']);
    expect(await failure(service.search({ countryCode: 'US', areaCode: '555', prefix: '1' }))).toEqual({
      status: 400,
      error: 'bad_request',
    });
  });
});
