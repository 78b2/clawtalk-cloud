// Sprint 12 request context: the request id a client may choose, the keyed IP hash the audit stores, the ALS store, and
// the middleware that binds both and counts HTTP answers by route and status.
import { EventEmitter } from 'node:events';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/config/env.schema.js';
import {
  currentRequestContext,
  deriveAuditIpKey,
  hashClientIp,
  parseRequestId,
  runWithRequestContext,
} from '../../src/common/observability/request-context.js';
import { RequestContextMiddleware } from '../../src/common/observability/request-context.middleware.js';
import { MetricsRegistry } from '../../src/common/observability/metrics.js';
import { TEST_JWT_SECRET } from '../helpers/env.js';

const KEY = deriveAuditIpKey(TEST_JWT_SECRET);

describe('parseRequestId', () => {
  it('keeps a well-formed client id (UUID or token of 8 to 64 safe characters)', () => {
    expect(parseRequestId('0f8fad5b-d9cb-469f-a165-70867728950e')).toBe('0f8fad5b-d9cb-469f-a165-70867728950e');
    expect(parseRequestId('req12345')).toBe('req12345');
  });

  it('refuses anything else, so a client can never inject a header or a log line through the id', () => {
    expect(parseRequestId(undefined)).toBeUndefined();
    expect(parseRequestId(['req12345', 'req67890'])).toBeUndefined();
    expect(parseRequestId('short')).toBeUndefined();
    expect(parseRequestId('a'.repeat(65))).toBeUndefined();
    expect(parseRequestId('has spaces in it')).toBeUndefined();
    expect(parseRequestId('x\r\nSet-Cookie: a=b')).toBeUndefined();
  });
});

describe('hashClientIp', () => {
  it('is a 64-character lower-case hex digest that is stable for one key and one address', () => {
    const h = hashClientIp(KEY, '203.0.113.7');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(hashClientIp(KEY, '203.0.113.7')).toBe(h);
  });

  it('treats the IPv4-mapped IPv6 form as the same address', () => {
    expect(hashClientIp(KEY, '::ffff:203.0.113.7')).toBe(hashClientIp(KEY, '203.0.113.7'));
  });

  it('differs between addresses and between keys (a plain hash of an IPv4 address could be reversed)', () => {
    expect(hashClientIp(KEY, '203.0.113.8')).not.toBe(hashClientIp(KEY, '203.0.113.7'));
    const otherKey = deriveAuditIpKey('another-secret-of-at-least-32-characters-long');
    expect(hashClientIp(otherKey, '203.0.113.7')).not.toBe(hashClientIp(KEY, '203.0.113.7'));
  });

  it('returns null when there is no address', () => {
    expect(hashClientIp(KEY, undefined)).toBeNull();
  });
});

describe('deriveAuditIpKey', () => {
  it('derives a 32-byte key from the JWT secret, deterministically and per secret', () => {
    expect(deriveAuditIpKey(TEST_JWT_SECRET)).toHaveLength(32);
    expect(deriveAuditIpKey(TEST_JWT_SECRET).equals(KEY)).toBe(true);
    expect(deriveAuditIpKey('another-secret-of-at-least-32-characters-long').equals(KEY)).toBe(false);
  });
});

describe('request context (AsyncLocalStorage)', () => {
  it('is undefined outside a request and visible across awaits inside one', async () => {
    expect(currentRequestContext()).toBeUndefined();
    await runWithRequestContext({ requestId: 'req12345', ipHash: null }, async () => {
      await new Promise((r) => setTimeout(r, 1));
      expect(currentRequestContext()).toEqual({ requestId: 'req12345', ipHash: null });
    });
    expect(currentRequestContext()).toBeUndefined();
  });
});

describe('RequestContextMiddleware', () => {
  function harness(opts: { incomingId?: string; ip?: string; route?: string; status?: number }) {
    const config = { get: vi.fn(() => TEST_JWT_SECRET) } as unknown as ConfigService<Env, true>;
    const metrics = new MetricsRegistry();
    const middleware = new RequestContextMiddleware(config, metrics);
    const req = Object.assign(new EventEmitter(), {
      headers: opts.incomingId === undefined ? {} : { 'x-request-id': opts.incomingId },
      ip: opts.ip,
      route: opts.route === undefined ? undefined : { path: opts.route },
      method: 'GET',
    });
    const headers: Record<string, string> = {};
    const res = Object.assign(new EventEmitter(), {
      statusCode: opts.status ?? 200,
      setHeader: (name: string, value: string) => {
        headers[name.toLowerCase()] = value;
      },
    });
    return { middleware, metrics, req, res, headers };
  }

  it('echoes a valid client request id, binds the context for the handler and hashes the client address', () => {
    const { middleware, req, res, headers } = harness({ incomingId: 'req-abcdef12', ip: '203.0.113.7' });
    let seen: ReturnType<typeof currentRequestContext>;
    middleware.use(req as never, res as never, () => {
      seen = currentRequestContext();
    });

    expect(headers['x-request-id']).toBe('req-abcdef12');
    expect(seen).toEqual({ requestId: 'req-abcdef12', ipHash: hashClientIp(KEY, '203.0.113.7') });
  });

  it('replaces an invalid client request id with a generated UUID', () => {
    const { middleware, req, res, headers } = harness({ incomingId: 'bad id\r\n', ip: '203.0.113.7' });
    middleware.use(req as never, res as never, () => undefined);
    expect(headers['x-request-id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('counts each answer once by route template and status (unmatched routes share one label)', async () => {
    const matched = harness({ route: '/supervisor/agents/:agentId/listen', status: 202, ip: '203.0.113.7' });
    matched.middleware.use(matched.req as never, matched.res as never, () => undefined);
    matched.res.emit('finish');
    matched.res.emit('finish');

    const unmatched = harness({ status: 404, ip: '203.0.113.7' });
    unmatched.middleware.use(unmatched.req as never, unmatched.res as never, () => undefined);
    unmatched.res.emit('finish');

    expect(await matched.metrics.render()).toContain(
      'azidtalk_http_requests_total{route="/supervisor/agents/:agentId/listen",status="202"} 2',
    );
    expect(await unmatched.metrics.render()).toContain('azidtalk_http_requests_total{route="unmatched",status="404"} 1');
  });
});
