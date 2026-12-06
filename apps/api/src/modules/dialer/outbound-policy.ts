import { Inject, Injectable } from '@nestjs/common';
import type { TenantId } from '../../database/tenant-id.js';
import { BillingService } from '../billing/billing.service.js';
import { OutboundPolicy } from './dialer-ports.js';

/**
 * The spend cap of the billing module (vault 31), as the dialer's outbound policy. Delegates to the exported
 * `BillingService.assertCanPlaceOutbound`, which refuses with `SpendCapReachedError` once the amount owed reaches the cap.
 */
@Injectable()
export class BillingOutboundPolicy extends OutboundPolicy {
  constructor(@Inject(BillingService) private readonly billing: BillingService) {
    super();
  }

  assertCanPlaceOutbound(tenantId: TenantId): Promise<void> {
    return this.billing.assertCanPlaceOutbound(tenantId);
  }
}
