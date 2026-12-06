import { Body, Controller, HttpCode, HttpStatus, Inject, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../auth/public.decorator.js';
import { type SignupReceipt, PublicSignupService } from './public-signup.service.js';

/** Self-serve signup. No token: the visitor has no account yet. Bounded by the per-IP limit and the honeypot. */
@Public()
@Controller('public/signup')
export class PublicSignupController {
  constructor(@Inject(PublicSignupService) private readonly service: PublicSignupService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  signup(@Req() req: Request, @Body() body: unknown): Promise<SignupReceipt> {
    return this.service.signup(req.ip ?? 'unknown', body);
  }
}
