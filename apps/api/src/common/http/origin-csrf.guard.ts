import { type CanActivate, type ExecutionContext, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CSRF_HEADER_NAME, CSRF_HEADER_VALUE } from '@azidtalk/shared-types';
import type { Request } from 'express';
import type { Env } from '../../config/env.schema.js';
import { isAllowedOrigin } from './origin.js';

/**
 * Enforces exact `Origin == WEB_ORIGIN` and `X-AZID-CSRF: 1` on cookie-bearing `POST /auth/*` endpoints (D11).
 */
@Injectable()
export class OriginCsrfGuard implements CanActivate {
  private readonly allowedOrigin: string;

  constructor(@Inject(ConfigService) config: ConfigService<Env, true>) {
    this.allowedOrigin = new URL(config.get('WEB_ORIGIN', { infer: true })).origin;
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const originHeader = req.headers.origin;
    const origin = typeof originHeader === 'string' ? originHeader : undefined;
    const csrfHeader = req.headers[CSRF_HEADER_NAME];
    if (!isAllowedOrigin(origin, this.allowedOrigin) || csrfHeader !== CSRF_HEADER_VALUE) {
      throw new ForbiddenException({ error: 'forbidden_origin' });
    }
    return true;
  }
}
