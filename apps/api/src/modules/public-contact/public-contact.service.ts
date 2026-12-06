import { createHash } from 'node:crypto';
import { BadRequestException, HttpException, Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { RATE_LIMIT_RULES, RateLimiter } from '../../common/contracts/index.js';
import { PrismaService } from '../../database/prisma.service.js';

/** Fields a prospect fills in on the public quote form. `website` is a honeypot: humans leave it empty. */
export const contactSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  company: z.string().trim().min(1).max(160),
  email: z.string().trim().toLowerCase().email().max(254),
  phone: z.string().trim().max(32).optional(),
  message: z.string().trim().min(10).max(4000),
  website: z.string().max(200).optional(),
});

export interface ContactReceipt {
  readonly status: 'received';
}

const RECEIVED: ContactReceipt = { status: 'received' };

@Injectable()
export class PublicContactService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
  ) {}

  /**
   * Stores one quote request. The IP is kept only as a SHA-256 hash, for rate limiting and abuse review. A filled
   * honeypot gets the same answer as a real request and stores nothing, so a bot cannot tell the difference.
   */
  async submit(ip: string, body: unknown): Promise<ContactReceipt> {
    const ipHash = createHash('sha256').update(ip).digest('hex');
    const limit = await this.limiter.consume(RATE_LIMIT_RULES.contactPerIp, ipHash);
    if (!limit.allowed) throw new HttpException({ error: 'rate_limited' }, 429);

    const parsed = contactSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
    const d = parsed.data;
    if (d.website) return RECEIVED;

    const phone = d.phone && d.phone.length > 0 ? d.phone : null;
    await this.prisma.$executeRaw`
      INSERT INTO contact_requests (name, company, email, phone, message, source_ip_hash)
      VALUES (${d.name}, ${d.company}, ${d.email}, ${phone}, ${d.message}, ${ipHash})`;
    return RECEIVED;
  }
}
