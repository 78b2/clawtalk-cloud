// The PSTN dial branch of the flow executor: destination policy and the spend cap run before any bridge (toll fraud).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowExecutorService } from '../../src/modules/routing/flow-executor.service.js';

const TENANT_ID = '0b1f2c3d-0000-4000-8000-0000000000aa';
const CALL_UUID = '6f1e2d3c-0000-4000-8000-000000000001';
const DID = '+16507107373';

function fakePrisma() {
  return {
    $queryRaw: async (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      if (text.includes('tenant_id_by_slug')) return [{ id: TENANT_ID }];
      return [];
    },
    withTenant: async (_t: string, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        tenant: { findUnique: async () => ({ status: 'ACTIVE' }) },
        didNumber: { findMany: async () => [{ number: DID }] },
      }),
  };
}

function fakeSession(dialed: string) {
  const calls = { bridge: [] as string[], hangup: [] as string[] };
  const session = {
    info: { dialedNumber: dialed, callUuid: CALL_UUID, initialTenantSlug: 'devtest', isExternalTrunkInbound: false },
    hungUp: false,
    setVar: async () => undefined,
    exportVar: async () => undefined,
    bridge: async (dial: string) => {
      calls.bridge.push(dial);
      return { cause: 'NORMAL_CLEARING' };
    },
    hangup: async (cause: string) => {
      calls.hangup.push(cause);
    },
  };
  return { session, calls };
}

function executorWith(
  billing: { assertCanPlaceOutbound: (t: string) => Promise<void> },
  limiter: { consume: (rule: unknown, key: string) => Promise<{ allowed: boolean }> } = { consume: async () => ({ allowed: true }) },
) {
  return new FlowExecutorService(
    fakePrisma() as never,
    {} as never,
    {} as never,
    {} as never,
    { events$: { subscribe: () => ({ unsubscribe: () => undefined }) } } as never,
    {} as never,
    billing as never,
    limiter as never,
  );
}

describe('PSTN dial guard in the flow executor', () => {
  const saved = { host: process.env.TELNYX_SIP_HOST, user: process.env.TELNYX_SIP_USERNAME };

  beforeEach(() => {
    process.env.TELNYX_SIP_HOST = 'sip.telnyx.com';
    process.env.TELNYX_SIP_USERNAME = 'test-user';
  });
  afterEach(() => {
    process.env.TELNYX_SIP_HOST = saved.host;
    process.env.TELNYX_SIP_USERNAME = saved.user;
    vi.restoreAllMocks();
  });

  it('refuses a country that is not open, before anything is bridged', async () => {
    const billing = { assertCanPlaceOutbound: vi.fn(async () => undefined) };
    const { session, calls } = fakeSession('+962791234567');
    await executorWith(billing).handleInboundSession(session as never);
    expect(calls.bridge).toEqual([]);
    expect(calls.hangup).toEqual(['CALL_REJECTED']);
    expect(billing.assertCanPlaceOutbound).not.toHaveBeenCalled();
  });

  it('refuses an allowed number when the spend cap is reached', async () => {
    const billing = { assertCanPlaceOutbound: vi.fn(async () => { throw Object.assign(new Error('cap'), { code: 'spend_cap_reached' }); }) };
    const { session, calls } = fakeSession('+14165550123');
    await executorWith(billing).handleInboundSession(session as never);
    expect(calls.bridge).toEqual([]);
    expect(calls.hangup).toEqual(['CALL_REJECTED']);
  });

  it('fails closed when the billing check itself errors', async () => {
    const billing = { assertCanPlaceOutbound: vi.fn(async () => { throw new Error('db down'); }) };
    const { session, calls } = fakeSession('+14165550123');
    await executorWith(billing).handleInboundSession(session as never);
    expect(calls.bridge).toEqual([]);
    expect(calls.hangup).toEqual(['CALL_REJECTED']);
  });

  it('refuses a number when the per-tenant PSTN rate limit is reached', async () => {
    const billing = { assertCanPlaceOutbound: vi.fn(async () => undefined) };
    const limiter = { consume: vi.fn(async () => ({ allowed: false })) };
    const { session, calls } = fakeSession('+14165550123');
    await executorWith(billing, limiter).handleInboundSession(session as never);
    expect(calls.bridge).toEqual([]);
    expect(calls.hangup).toEqual(['CALL_REJECTED']);
  });

  it('bridges an allowed number through the Telnyx gateway when the cap allows it', async () => {
    const billing = { assertCanPlaceOutbound: vi.fn(async () => undefined) };
    const { session, calls } = fakeSession('+14165550123');
    await executorWith(billing).handleInboundSession(session as never);
    expect(calls.bridge).toHaveLength(1);
    expect(calls.bridge[0]).toContain('sofia/gateway/telnyx/+14165550123');
    expect(calls.bridge[0]).toContain(`origination_caller_id_number=${DID}`);
  });
});
