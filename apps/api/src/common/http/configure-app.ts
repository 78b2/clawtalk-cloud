import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  type INestApplication,
  Logger,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ApiErrorCode, CSRF_HEADER_NAME } from '@azidtalk/shared-types';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import type { Env } from '../../config/env.schema.js';
import { DependencyUnavailableError } from '../contracts/dependency-unavailable.error.js';
import { MissingTenantContextError, TenantContext } from '../tenant-context/tenant-context.js';
import { isAllowedOrigin } from './origin.js';
import { OriginIoAdapter } from './origin-io.adapter.js';

const JSON_BODY_LIMIT = '16kb';

const STATUS_TO_ERROR_CODE: Readonly<Record<number, ApiErrorCode>> = {
  [HttpStatus.BAD_REQUEST]: 'bad_request',
  [HttpStatus.UNAUTHORIZED]: 'unauthorized',
  [HttpStatus.FORBIDDEN]: 'forbidden',
  [HttpStatus.NOT_FOUND]: 'not_found',
  [HttpStatus.CONFLICT]: 'conflict',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'payload_too_large',
  [HttpStatus.TOO_MANY_REQUESTS]: 'rate_limited',
  [HttpStatus.SERVICE_UNAVAILABLE]: 'unavailable',
};

function statusToCode(status: number): string {
  return STATUS_TO_ERROR_CODE[status] ?? (status >= 500 ? 'internal_error' : 'bad_request');
}

function readExpressErrorStatus(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null;
  const rec = err as { status?: unknown; statusCode?: unknown; type?: unknown };
  if (rec.type === 'entity.too.large') return HttpStatus.PAYLOAD_TOO_LARGE;
  const rawStatus = typeof rec.status === 'number' ? rec.status : typeof rec.statusCode === 'number' ? rec.statusCode : null;
  if (rawStatus !== null && rawStatus >= 400 && rawStatus < 600) return rawStatus;
  return null;
}

@Catch()
class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpException');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    if (res.headersSent) return;

    if (exception instanceof DependencyUnavailableError) {
      this.logger.warn(`Dependency unavailable: ${exception.dependency}`);
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({ error: 'unavailable' satisfies ApiErrorCode });
      return;
    }

    if (exception instanceof MissingTenantContextError) {
      this.logger.error('MissingTenantContextError escaped request handling');
      res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ error: 'internal_error' satisfies ApiErrorCode });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const explicitCode =
        typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string' && /^[a-z0-9_]+$/.test(body.error)
          ? body.error
          : null;
      const code = explicitCode ?? statusToCode(status);
      if (status >= 500) {
        this.logger.error(`HTTP ${status}: ${exception.message}`);
      }
      // The one structured answer: why a call flow was refused. Its issues carry only our codes and the caller's own labels.
      const issues = code === 'invalid_flow' && typeof body === 'object' && body !== null && 'issues' in body ? body.issues : undefined;
      res.status(status).json(issues === undefined ? { error: code } : { error: code, issues });
      return;
    }

    const expressStatus = readExpressErrorStatus(exception);
    if (expressStatus !== null) {
      res.status(expressStatus).json({ error: statusToCode(expressStatus) });
      return;
    }

    const msg = exception instanceof Error ? exception.message : String(exception);
    this.logger.error(`Unhandled exception: ${msg}`);
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ error: 'internal_error' satisfies ApiErrorCode });
  }
}

function normalizeRemoteAddr(raw: string | undefined): string {
  if (!raw) return 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
}

/**
 * Resolves the client IP obeying `TRUST_PROXY_HOPS` (0 ignores X-Forwarded-For; N > 0 reads the Nth hop from right).
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  xForwardedFor: string | string[] | undefined,
  trustProxyHops: number,
): string {
  if (trustProxyHops > 0 && xForwardedFor !== undefined) {
    const raw = Array.isArray(xForwardedFor) ? xForwardedFor.join(',') : xForwardedFor;
    const hops = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (hops.length > 0) {
      const idx = Math.max(0, hops.length - trustProxyHops);
      const chosen = hops[idx];
      if (chosen) return normalizeRemoteAddr(chosen);
    }
  }
  return normalizeRemoteAddr(remoteAddress);
}

/**
 * Shared HTTP + WebSocket hardening wiring used by `main.ts` and every Nest integration test (spec 21 WP2).
 */
export function configureApp(app: INestApplication, env: Env): void {
  const expressApp = app as NestExpressApplication;
  expressApp.disable('x-powered-by');
  expressApp.set('trust proxy', env.TRUST_PROXY_HOPS > 0 ? env.TRUST_PROXY_HOPS : false);
  expressApp.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  app.use(helmet());

  const allowedOrigin = new URL(env.WEB_ORIGIN).origin;
  app.enableCors({
    origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) =>
      cb(null, isAllowedOrigin(origin, allowedOrigin)),
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', CSRF_HEADER_NAME],
    // Not CORS-safelisted: without this the web login page cannot read it for "Try again in N minutes" (§10).
    exposedHeaders: ['Retry-After'],
  });

  const tenantContext = app.get(TenantContext);
  app.use((_req: Request, res: Response, next: NextFunction) => {
    // Every answer is private (tokens, CDRs, voicemail audio) and shared workstations keep a browser cache.
    res.setHeader('Cache-Control', 'no-store');
    tenantContext.run(next);
  });

  app.useGlobalFilters(new ApiExceptionFilter());
  app.useWebSocketAdapter(new OriginIoAdapter(app, allowedOrigin));
}
