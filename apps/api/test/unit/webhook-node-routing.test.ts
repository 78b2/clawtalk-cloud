// Sprint 11 (task 6.8): the webhook node. Its three outputs (graph rules), its schema, and the executor routing a call by
// the outcome of the pinned request. The egress itself is mocked here; its policy is tested in webhook-egress*.test.ts.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { FlowNodeType, branchesFor, validateFlowGraph, type CallFlowDocument } from '@azidtalk/shared-types';
import { parseCallFlowDocument } from '../../src/modules/routing/flow-validation.js';
import { FlowExecutorService } from '../../src/modules/routing/flow-executor.service.js';
import { postWebhookSafely } from '../../src/modules/webhooks/webhook-egress.js';

vi.mock('../../src/modules/webhooks/webhook-egress.js', () => ({ postWebhookSafely: vi.fn() }));

const position = { x: 0, y: 0 };
const TONE_OK = 'tone_stream://%(400,200,440)';
const TONE_ERR = 'tone_stream://%(400,200,660)';
const TONE_SLOW = 'tone_stream://%(800,200,440);loops=2';
const TENANT_ID = '0b1f2c3d-0000-4000-8000-0000000000aa';
const CALL_UUID = '6f1e2d3c-0000-4000-8000-000000000001';
const URL_OK = 'https://crm.example.test/lookup';

const webhookDoc = (data: object = { url: URL_OK, timeoutMs: 1200 }): CallFlowDocument => ({
  entryNodeId: 'entry',
  nodes: [
    { id: 'entry', type: FlowNodeType.ENTRY, position, data: {} },
    { id: 'hook', type: FlowNodeType.WEBHOOK, position, data },
    { id: 'vip', type: FlowNodeType.PLAYBACK, position, data: { audioSource: TONE_OK } },
    { id: 'retry', type: FlowNodeType.PLAYBACK, position, data: { audioSource: TONE_ERR } },
    { id: 'slow', type: FlowNodeType.PLAYBACK, position, data: { audioSource: TONE_SLOW } },
    { id: 'bye', type: FlowNodeType.HANGUP, position, data: {} },
  ],
  edges: [
    { id: '1', source: 'entry', target: 'hook', condition: 'default' },
    { id: '2', source: 'hook', target: 'vip', condition: 'success' },
    { id: '3', source: 'hook', target: 'retry', condition: 'error' },
    { id: '4', source: 'hook', target: 'slow', condition: 'timeout' },
    { id: '5', source: 'vip', target: 'bye', condition: 'default' },
    { id: '6', source: 'retry', target: 'bye', condition: 'default' },
    { id: '7', source: 'slow', target: 'bye', condition: 'default' },
  ],
});

describe('the webhook node has three outputs and no default', () => {
  it('lists success, error and timeout as its branches', () => {
    expect([...branchesFor(FlowNodeType.WEBHOOK)]).toEqual(['success', 'error', 'timeout']);
  });

  it('accepts a flow that uses all three outputs', () => {
    expect(validateFlowGraph(webhookDoc())).toEqual([]);
  });

  it('refuses a default output from a webhook node, because the executor never emits one', () => {
    const doc = webhookDoc();
    const bad: CallFlowDocument = { ...doc, edges: [...doc.edges.filter((e) => e.source !== 'hook'), { id: 'x', source: 'hook', target: 'bye', condition: 'default' }] };
    expect(validateFlowGraph(bad).map((i) => i.code)).toContain('unknown_branch');
  });
});

describe('the webhook node schema', () => {
  it('accepts an https URL and a timeout between 500 and 3000 ms', () => {
    expect(parseCallFlowDocument(webhookDoc({ url: URL_OK, timeoutMs: 500 }))).not.toBeNull();
    expect(parseCallFlowDocument(webhookDoc({ url: URL_OK, timeoutMs: 3000 }))).not.toBeNull();
    expect(parseCallFlowDocument(webhookDoc({ url: URL_OK }))).not.toBeNull();
  });

  it.each([
    ['a plain http URL outside development', { url: 'http://crm.example.test/x', timeoutMs: 1200 }],
    ['a URL with credentials', { url: 'https://user:pw@crm.example.test/', timeoutMs: 1200 }],
    ['an IP literal', { url: 'https://169.254.169.254/latest/meta-data', timeoutMs: 1200 }],
    ['a non-default port', { url: 'https://crm.example.test:8443/', timeoutMs: 1200 }],
    ['a URL with a space', { url: 'https://crm.example.test/a b', timeoutMs: 1200 }],
    ['a timeout below 500 ms', { url: URL_OK, timeoutMs: 499 }],
    ['a timeout above 3000 ms', { url: URL_OK, timeoutMs: 3001 }],
    ['a missing URL', { timeoutMs: 1200 }],
  ])('refuses %s', (_label, data) => {
    expect(parseCallFlowDocument(webhookDoc(data as object))).toBeNull();
  });
});

describe('the executor routes a call by the webhook outcome', () => {
  const egress = vi.mocked(postWebhookSafely);

  let tx: { webhookAllowedHost: { findMany: ReturnType<typeof vi.fn> } };
  let prisma: { withTenant: ReturnType<typeof vi.fn> };
  let session: { hungUp: boolean; info: { callUuid: string }; playback: ReturnType<typeof vi.fn>; hangup: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    tx = { webhookAllowedHost: { findMany: vi.fn(async () => [{ host: 'crm.example.test' }]) } };
    prisma = { withTenant: vi.fn(async (_tenant: string, fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) };
    session = {
      hungUp: false,
      info: { callUuid: CALL_UUID },
      playback: vi.fn(async () => undefined),
      hangup: vi.fn(async () => {
        session.hungUp = true;
      }),
    };
  });

  const executor = () =>
    new FlowExecutorService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      { events$: { subscribe: () => ({ unsubscribe: () => undefined }) } } as never,
      {} as never,
      { assertCanPlaceOutbound: async () => undefined } as never,
      { consume: async () => ({ allowed: true }) } as never,
    );

  const run = (doc: CallFlowDocument) =>
    executor().executeFlowDocument({
      session: session as never,
      tenantId: TENANT_ID as never,
      tenantSlug: 'devtest',
      dialedNumber: '9001',
      doc,
    });

  it.each([
    ['success', { outcome: 'success', status: 200, reason: 'ok' }, TONE_OK],
    ['error', { outcome: 'error', status: 503, reason: 'status' }, TONE_ERR],
    ['timeout', { outcome: 'timeout', status: null, reason: 'timeout' }, TONE_SLOW],
  ] as const)('%s takes the matching branch and nothing else', async (_name, result, audio) => {
    egress.mockResolvedValueOnce(result);
    await run(webhookDoc());
    expect(session.playback.mock.calls).toEqual([[audio]]);
    expect(session.hangup).toHaveBeenCalledTimes(1);
  });

  it('sends the pinned request with the budget and a body of the call uuid and tenant slug only', async () => {
    egress.mockResolvedValueOnce({ outcome: 'success', status: 200, reason: 'ok' } as never);
    await run(webhookDoc());
    expect(egress).toHaveBeenCalledTimes(1);
    const req = egress.mock.calls[0]![0];
    expect(req).toMatchObject({ url: URL_OK, timeoutMs: 1200, allowedHosts: ['crm.example.test'], allowHttp: false });
    expect(Object.keys(JSON.parse(req.body) as object).sort()).toEqual(['callUuid', 'tenantSlug']);
    expect(JSON.parse(req.body)).toEqual({ callUuid: CALL_UUID, tenantSlug: 'devtest' });
  });

  it('the budget defaults to 1500 ms when the node does not set one', async () => {
    egress.mockResolvedValueOnce({ outcome: 'success', status: 204, reason: 'ok' } as never);
    await run(webhookDoc({ url: URL_OK }));
    expect(egress.mock.calls[0]![0]).toMatchObject({ timeoutMs: 1500 });
  });

  it('an allow-list that cannot be read is an error branch, never a crash', async () => {
    prisma.withTenant.mockRejectedValueOnce(new Error('db down'));
    await run(webhookDoc());
    expect(egress).not.toHaveBeenCalled();
    expect(session.playback.mock.calls).toEqual([[TONE_ERR]]);
  });
});
