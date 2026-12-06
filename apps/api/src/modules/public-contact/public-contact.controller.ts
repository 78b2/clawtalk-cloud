import { Body, Controller, HttpCode, HttpStatus, Inject, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../auth/public.decorator.js';
import { type ContactReceipt, PublicContactService } from './public-contact.service.js';

/** Public quote form. No token: a prospect has no account yet. Abuse is bounded by the per-IP limit and the honeypot. */
@Public()
@Controller('public/contact')
export class PublicContactController {
  constructor(@Inject(PublicContactService) private readonly service: PublicContactService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  submit(@Req() req: Request, @Body() body: unknown): Promise<ContactReceipt> {
    return this.service.submit(req.ip ?? 'unknown', body);
  }
}
