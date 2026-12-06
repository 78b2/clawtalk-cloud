import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Post, Query, Req } from '@nestjs/common';
import {
  UserRole,
  type BillingBalanceResponse,
  type BillingUsageResponse,
  type InvoiceRecord,
  type IssueInvoiceResponse,
} from '@azidtalk/shared-types';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { MAX_USAGE_RANGE_DAYS, inclusiveDays, isIsoDate } from './billing-dates.js';
import { BillingService } from './billing.service.js';
import { InvoiceService } from './invoice.service.js';
import { RatingService } from './rating.service.js';

const isoDate = z.string().refine(isIsoDate, { message: 'expected a real YYYY-MM-DD date' });

const issuePeriodSchema = z
  .object({ from: isoDate, to: isoDate })
  .refine((q) => q.to >= q.from, { message: 'to must not be before from' })
  .refine((q) => inclusiveDays(q.from, q.to) <= MAX_USAGE_RANGE_DAYS, { message: 'range is longer than 366 days' });

const usageQuerySchema = z
  .object({
    from: isoDate,
    to: isoDate,
    limit: z.coerce.number().int().min(1).max(500).default(100),
  })
  .refine((q) => q.to >= q.from, { message: 'to must not be before from' })
  .refine((q) => inclusiveDays(q.from, q.to) <= MAX_USAGE_RANGE_DAYS, { message: 'range is longer than 366 days' });

/**
 * Billing reads for tenant administrators (Sprint 9 task 9.5, vault 31). ADMIN and above only. Tenant scope comes from the
 * verified token, through the service's `withTenant` call. Balances and usage are read-only.
 */
@Controller('billing')
export class BillingController {
  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(RatingService) private readonly rating: RatingService,
    @Inject(InvoiceService) private readonly invoices: InvoiceService,
  ) {}

  @Get('balance')
  @Roles(UserRole.ADMIN)
  balance(@Req() req: AuthenticatedRequest): Promise<BillingBalanceResponse> {
    return this.billing.getBalance(req.user!.tenantId);
  }

  @Get('usage')
  @Roles(UserRole.ADMIN)
  usage(@Req() req: AuthenticatedRequest, @Query() query: Record<string, unknown>): Promise<BillingUsageResponse> {
    const parsed = usageQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
    return this.billing.getUsage(req.user!.tenantId, parsed.data);
  }

  @Get('invoices')
  @Roles(UserRole.ADMIN)
  listInvoices(@Req() req: AuthenticatedRequest): Promise<InvoiceRecord[]> {
    return this.billing.listInvoices(req.user!.tenantId);
  }

  /**
   * Issues one invoice for a period (Sprint 12). Rates the tenant's pending CDRs first, so the period is complete up to
   * now, then invoices the uninvoiced billable usage in it through the existing immutable invoice rules.
   */
  @Post('invoices/issue')
  @HttpCode(200)
  @Roles(UserRole.ADMIN)
  async issueInvoice(@Req() req: AuthenticatedRequest, @Body() body: unknown): Promise<IssueInvoiceResponse> {
    const parsed = issuePeriodSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
    const tenantId = req.user!.tenantId;
    await this.rating.rateNewCdrs(tenantId);
    const invoice = await this.invoices.issueInvoice(tenantId, parsed.data);
    return { invoice };
  }
}
