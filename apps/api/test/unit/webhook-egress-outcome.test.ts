// Sprint 11 (task 6.8): every answer maps to exactly one outcome, and the deadline covers DNS as well as the socket.
import { describe, expect, it, vi } from 'vitest';
import { postWebhookSafely, type PinnedRequest } from '../../src/modules/webhooks/webhook-egress.js';

const PUBLIC = { address: '93.184.216.34', family: 4 as const };
const base = { url: 'https://crm.example.test/hook', allowedHosts: ['crm.example.test'], allowHttp: false, timeoutMs: 1500, body: '{"callUuid":"x"}' };

describe('postWebhookSafely: one outcome per answer', () => {
  it('a 2xx answer is success, over the one address that was resolved, and the resolver is asked once', async () => {
    const resolve = vi.fn(async () => [PUBLIC]);
    const transport = vi.fn<(req: PinnedRequest) => Promise<{ status: number }>>(async () => ({ status: 204 }));
    await expect(postWebhookSafely(base, { resolve, transport })).resolves.toEqual({ outcome: 'success', status: 204, reason: 'ok' });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]![0]).toMatchObject({ address: PUBLIC.address, family: 4, hostname: 'crm.example.test', port: 443, path: '/hook', protocol: 'https:' });
  });

  it('a DNS answer that changes after the lookup cannot move the connection', async () => {
    const resolve = vi
      .fn<(h: string) => Promise<Array<{ address: string; family: 4 | 6 }>>>()
      .mockResolvedValueOnce([PUBLIC])
      .mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    const transport = vi.fn<(req: PinnedRequest) => Promise<{ status: number }>>(async () => ({ status: 200 }));
    await postWebhookSafely(base, { resolve, transport });
    expect(transport.mock.calls.map((c) => c[0].address)).toEqual([PUBLIC.address]);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('a 3xx answer is an error and the redirect is never followed', async () => {
    const transport = vi.fn<(req: PinnedRequest) => Promise<{ status: number }>>(async () => ({ status: 302 }));
    await expect(postWebhookSafely(base, { resolve: async () => [PUBLIC], transport })).resolves.toEqual({
      outcome: 'error',
      status: 302,
      reason: 'redirect',
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([404, 500, 503])('a %i answer is an error that keeps its status', async (status) => {
    await expect(postWebhookSafely(base, { resolve: async () => [PUBLIC], transport: async () => ({ status }) })).resolves.toEqual({
      outcome: 'error',
      status,
      reason: 'status',
    });
  });

  it('a socket failure is an error (connect), never a timeout', async () => {
    const transport = async () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    await expect(postWebhookSafely(base, { resolve: async () => [PUBLIC], transport })).resolves.toEqual({
      outcome: 'error',
      status: null,
      reason: 'connect',
    });
  });

  it('a certificate failure is an error (tls)', async () => {
    const transport = async () => Promise.reject(Object.assign(new Error('self-signed'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }));
    await expect(postWebhookSafely(base, { resolve: async () => [PUBLIC], transport })).resolves.toMatchObject({ outcome: 'error', reason: 'tls' });
  });

  it('a server that never answers is a timeout, and the call is not held past the budget', async () => {
    const transport = (req: PinnedRequest) => new Promise<{ status: number }>((_, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    const started = Date.now();
    await expect(postWebhookSafely({ ...base, timeoutMs: 500 }, { resolve: async () => [PUBLIC], transport })).resolves.toEqual({
      outcome: 'timeout',
      status: null,
      reason: 'timeout',
    });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('a DNS lookup that never returns is a timeout, not an error', async () => {
    const started = Date.now();
    const res = await postWebhookSafely({ ...base, timeoutMs: 500 }, { resolve: () => new Promise(() => undefined), transport: async () => ({ status: 200 }) });
    expect(res).toEqual({ outcome: 'timeout', status: null, reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('the budget covers DNS and the socket together: a slow DNS leaves no time for the request', async () => {
    const transport = vi.fn(async () => ({ status: 200 }));
    const slowDns = () => new Promise<Array<{ address: string; family: 4 }>>((resolve) => setTimeout(() => resolve([PUBLIC]), 700));
    const res = await postWebhookSafely({ ...base, timeoutMs: 500 }, { resolve: slowDns, transport });
    expect(res.outcome).toBe('timeout');
    expect(transport).not.toHaveBeenCalled();
  });
});
