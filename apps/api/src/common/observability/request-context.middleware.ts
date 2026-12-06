import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type NestMiddleware } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';
import type { Env } from '../../config/env.schema.js';
import { type Counter, MetricsRegistry } from './metrics.js';
import { deriveAuditIpKey, hashClientIp, parseRequestId, runWithRequestContext } from './request-context.js';

const UNMATCHED_ROUTE = 'unmatched';

/** The route template Express matched (for example `/call-flows/:id`), never the raw URL, so labels stay bounded. */
function routeLabel(req: Request): string {
  const path = (req.route as { path?: unknown } | undefined)?.path;
  return typeof path === 'string' ? path : UNMATCHED_ROUTE;
}

/**
 * Runs first on every HTTP request (spec 39). It:
 * 1. takes the client's `X-Request-Id` when it is well formed, otherwise generates one, and echoes it in the response;
 * 2. binds the request context (request id and keyed IP hash) for everything the request does, so audit rows carry them;
 * 3. counts the answer once, when the response finishes, as `azidtalk_http_requests_total{route,status}`.
 */
@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  private readonly ipKey: Buffer;
  private readonly httpRequests: Counter;

  constructor(
    @Inject(ConfigService) config: ConfigService<Env, true>,
    @Inject(MetricsRegistry) metrics: MetricsRegistry,
  ) {
    this.ipKey = deriveAuditIpKey(config.get('JWT_SECRET', { infer: true }));
    this.httpRequests = metrics.counter('azidtalk_http_requests_total', 'HTTP answers by route template and status.', [
      'route',
      'status',
    ]);
  }

  use(req: Request, res: Response, next: NextFunction): void {
    const requestId = parseRequestId(req.headers['x-request-id']) ?? randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const ipHash = hashClientIp(this.ipKey, req.ip);
    res.on('finish', () => {
      this.httpRequests.inc({ route: routeLabel(req), status: String(res.statusCode) });
    });
    runWithRequestContext({ requestId, ipHash }, () => next());
  }
}
