/**
 * Payment adapter interface (Sprint 9, vault 31). The only implementation shipped is `DisabledPaymentAdapter`, which
 * refuses every charge. Real providers need the user's payment-provider account and are a later step. Tests use the
 * in-memory double in apps/api/test/helpers/in-memory-payment-adapter.ts, which moves no money.
 */

export interface PaymentRequest {
  readonly tenantId: string;
  readonly amountMinor: bigint;
  readonly currency: string;
  /** The caller's key. A provider must treat a repeated key as the same charge. */
  readonly idempotencyKey: string;
}

export type PaymentOutcome =
  { readonly status: 'SUCCEEDED'; readonly providerRef: string } | { readonly status: 'DECLINED'; readonly reason: string };

export interface PaymentAdapter {
  charge(request: PaymentRequest): Promise<PaymentOutcome>;
}

/** Injection token for the adapter. */
export const PAYMENT_ADAPTER = 'BILLING_PAYMENT_ADAPTER';

export class PaymentProviderNotConfiguredError extends Error {
  readonly code = 'payment_provider_not_configured';

  constructor(message = 'No payment provider is configured: charging is disabled until the provider account exists') {
    super(message);
    this.name = 'PaymentProviderNotConfiguredError';
  }
}

/** The default binding: no money moves, ever. */
export class DisabledPaymentAdapter implements PaymentAdapter {
  charge(): Promise<PaymentOutcome> {
    return Promise.reject(new PaymentProviderNotConfiguredError());
  }
}
