/**
 * Sprint 9 number provisioning contracts (number shop). Types only, no runtime code.
 * Prices are decimal strings (never floats) with an ISO 4217 currency code.
 */

export interface NumberPrice {
  amount: string;
  currency: string;
}

export type InventoryNumberType = 'LOCAL' | 'TOLL_FREE';

/** One orderable number as the carrier quotes it. */
export interface InventoryNumber {
  numberE164: string;
  /** ISO 3166-1 alpha-2, uppercase. */
  countryCode: string;
  areaCode: string | null;
  locality: string | null;
  numberType: InventoryNumberType;
  monthlyPrice: NumberPrice;
  setupPrice: NumberPrice;
}

/** Query of `GET /numbers/inventory/search`. `areaCode` and `prefix` are mutually exclusive. */
export interface NumberSearchParams {
  countryCode: string;
  areaCode?: string;
  /** Leading digits of the E.164 number, without the plus sign (for example `1212`). */
  prefix?: string;
  /** Optional ISO-3166-2 US/CA state/province code (for example `FL`). */
  region?: string;
  /** Optional number type filter (`LOCAL` or `TOLL_FREE`). */
  numberType?: InventoryNumberType;
  /** 1 to 50, default 20. */
  limit?: number;
}

/** Carrier-owned number available on the upstream SignalWire, Telnyx or Vonage account for 1-click tenant import. */
export interface OwnedCarrierNumber {
  numberE164: string;
  countryCode: string;
  status: 'AVAILABLE_TO_IMPORT' | 'ASSIGNED_HERE';
  didId: string | null;
}

/** Body of `POST /numbers/inventory/import`: assigns an already-owned carrier DID to the current tenant. */
export interface NumberImportRequest {
  numberE164: string;
  label?: string;
}

/** Body of `POST /numbers/inventory/preview`: shows the price and issues a single-use confirmation token. */
export interface NumberPreviewRequest {
  numberE164: string;
}

export interface NumberPreviewResponse {
  numberE164: string;
  monthlyPrice: NumberPrice;
  setupPrice: NumberPrice;
  /** Single use, bound to this tenant and this number, valid for 5 minutes. Never stored in plain text by the API. */
  confirmationToken: string;
  /** ISO 8601 instant after which the token is refused. */
  expiresAt: string;
}

/** Body of `POST /numbers/inventory/order`. Refused without a fresh, unused, matching token. */
export interface NumberOrderRequest {
  numberE164: string;
  confirmationToken: string;
}

/** Error codes of the number shop endpoints (the `error` field of an HTTP error body). */
export type NumberInventoryErrorCode =
  | 'bad_request'
  | 'not_found'
  | 'number_not_available'
  | 'confirmation_required'
  | 'confirmation_invalid'
  | 'number_taken'
  | 'number_unavailable'
  | 'number_in_use'
  | 'provider_unavailable'
  | 'numbers_provider_unconfigured';
