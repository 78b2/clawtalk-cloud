import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { AuthSessionResponse, MeResponse } from '@azidtalk/shared-types';
import type { Request, Response } from 'express';
import { OriginCsrfGuard } from '../../common/http/origin-csrf.guard.js';
import type { AuthenticatedRequest } from './auth.guard.js';
import {
  AccountDisabledWithClearError,
  AuthService,
  InvalidSessionError,
  RateLimitExceededError,
  RevocationIncompleteError,
} from './auth.service.js';
import { Public } from './public.decorator.js';

@Controller('auth')
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Public()
  @UseGuards(OriginCsrfGuard)
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSessionResponse> {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await this.auth.login(body, req.ip ?? 'unknown', req.headers['user-agent']);
      res.append('Set-Cookie', result.cookieHeader);
      return result.body;
    } catch (err) {
      if (err instanceof RateLimitExceededError) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
        throw new HttpException({ error: 'rate_limited' }, HttpStatus.TOO_MANY_REQUESTS);
      }
      throw err;
    }
  }

  @Public()
  @UseGuards(OriginCsrfGuard)
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<AuthSessionResponse> {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await this.auth.refresh(req.headers.cookie, req.ip ?? 'unknown');
      res.append('Set-Cookie', result.cookieHeader);
      return result.body;
    } catch (err) {
      if (err instanceof RateLimitExceededError) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
        throw new HttpException({ error: 'rate_limited' }, HttpStatus.TOO_MANY_REQUESTS);
      }
      if (
        err instanceof InvalidSessionError ||
        err instanceof AccountDisabledWithClearError ||
        err instanceof RevocationIncompleteError
      ) {
        res.append('Set-Cookie', err.clearCookieHeader);
      }
      throw err;
    }
  }

  @Public()
  @UseGuards(OriginCsrfGuard)
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    // Always emit the clearing cookie even if Redis fails when revoking SIP (§6).
    res.append('Set-Cookie', this.auth.buildClearCookie());
    await this.auth.logout(req.headers.cookie);
  }

  @Get('me')
  async me(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response): Promise<MeResponse> {
    res.setHeader('Cache-Control', 'no-store');
    const user = req.user!;
    return this.auth.me(user.sub);
  }
}
