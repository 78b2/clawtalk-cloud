import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller.js';
import { BillingService } from './billing.service.js';
import { InvoiceService } from './invoice.service.js';
import { DisabledPaymentAdapter, PAYMENT_ADAPTER } from './payment-adapter.js';
import { RatingService } from './rating.service.js';
import { readRatingSchedulerConfig } from './rating-scheduler.js';
import { RATING_SCHEDULER_CONFIG, RatingSchedulerService } from './rating-scheduler.service.js';
import { SubscriptionController } from './subscription.controller.js';
import { SubscriptionService } from './subscription.service.js';
import { SubscriptionSweepService } from './subscription-sweep.service.js';

/**
 * Billing engine (Sprint 9, completed in Sprint 12). The payment adapter is bound to `DisabledPaymentAdapter`: no money moves
 * until a real provider is bound, which needs the user's payment-provider account.
 *
 * - Rating runs from `POST /billing/invoices/issue` (before it invoices) and from the opt-in scheduler
 *   (`BILLING_RATING_ENABLED=true`, interval `BILLING_RATING_INTERVAL_MS`, default 60 s). Both use the same idempotent
 *   `RatingService`, so running both is safe.
 * - `BillingService` is exported. The telephony code calls `assertCanPlaceOutbound` on it before a PSTN OUTBOUND originate.
 */
@Module({
  controllers: [BillingController, SubscriptionController],
  providers: [
    BillingService,
    RatingService,
    InvoiceService,
    { provide: PAYMENT_ADAPTER, useClass: DisabledPaymentAdapter },
    { provide: RATING_SCHEDULER_CONFIG, useFactory: () => readRatingSchedulerConfig(process.env) },
    RatingSchedulerService,
    SubscriptionService,
    SubscriptionSweepService,
  ],
  exports: [BillingService, RatingService, InvoiceService, SubscriptionService],
})
export class BillingModule {}
