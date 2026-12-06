// In-memory test double for the billing PaymentAdapter (Sprint 9). It charges nothing: it records requests and answers
// with a fake provider reference. Real payment is a later step that needs the user's payment-provider account.
// Test infrastructure only, never imported by src/.
import type { PaymentAdapter, PaymentOutcome, PaymentRequest } from '../../src/modules/billing/payment-adapter.js';

export class InMemoryPaymentAdapter implements PaymentAdapter {
  readonly requests: PaymentRequest[] = [];
  /** When true, the next charge is declined (no money moves in any case). */
  declineNext = false;
  private seq = 0;

  async charge(request: PaymentRequest): Promise<PaymentOutcome> {
    this.requests.push(request);
    if (this.declineNext) {
      this.declineNext = false;
      return { status: 'DECLINED', reason: 'test decline' };
    }
    this.seq += 1;
    return { status: 'SUCCEEDED', providerRef: `mem_${this.seq}` };
  }
}
