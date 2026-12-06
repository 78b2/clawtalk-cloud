import type { InventoryNumber, InventoryNumberType } from '@azidtalk/shared-types';

/**
 * Sprint 9 inventory port. Provider-agnostic: the in-memory double (tests, dev), Telnyx and Vonage adapters
 * implement it. Nothing here buys, ports or pays for a number on its own. Purchases are reachable only through
 * `NumbersInventoryService.order`, which requires a fresh single-use confirmation token.
 */
export interface SearchCriteria {
  /** ISO 3166-1 alpha-2, uppercase. */
  countryCode: string;
  /** Exact area code (national significant digits). Mutually exclusive with `prefix`. */
  areaCode?: string;
  /** Leading digits of the E.164 number without the plus sign. Mutually exclusive with `areaCode`. */
  prefix?: string;
  /** Optional US/CA region/state code (e.g. `FL`). */
  region?: string;
  /** Optional number type (`LOCAL` | `TOLL_FREE`). */
  numberType?: InventoryNumberType;
  limit: number;
}

export interface OwnedNumber {
  numberE164: string;
  countryCode: string;
}

export interface NumberProvider {
  /** Orderable numbers that match the criteria, with their prices. */
  search(criteria: SearchCriteria): Promise<InventoryNumber[]>;
  /** The price of one number if it can be ordered now, otherwise `null`. Used by the preview. */
  quote(numberE164: string): Promise<InventoryNumber | null>;
  /** Buys one number. Throws `NumberUnavailableError` when it is not orderable (including already owned). */
  order(numberE164: string): Promise<OwnedNumber>;
  /** Returns one owned number to the carrier. Throws `NumberNotOwnedError` when the carrier does not own it. */
  release(numberE164: string): Promise<void>;
  /** Every number the platform account owns at the carrier. */
  listOwned(): Promise<OwnedNumber[]>;
  /** Optional best-effort carrier inbound handler binding (used when importing already-owned DIDs). */
  bindToTrunk?(numberE164: string): Promise<void>;
}

/** The number cannot be bought right now (not in inventory, or already owned). Safe to show to an Admin. */
export class NumberUnavailableError extends Error {
  constructor(readonly numberE164?: string) {
    super('number_unavailable');
    this.name = 'NumberUnavailableError';
  }
}

/** The carrier does not own the number, so it cannot be released. */
export class NumberNotOwnedError extends Error {
  constructor(readonly numberE164?: string) {
    super('number_not_owned');
    this.name = 'NumberNotOwnedError';
  }
}

/** The carrier is unreachable or failed. The message never carries provider details or credentials. */
export class NumberProviderUnavailableError extends Error {
  constructor() {
    super('provider_unavailable');
    this.name = 'NumberProviderUnavailableError';
  }
}

/**
 * No usable provider is configured (no switch, no key, unknown value, or the test double in production). Every call
 * refuses before any network I/O.
 */
export class NumberProviderUnconfiguredError extends Error {
  constructor() {
    super('numbers_provider_unconfigured');
    this.name = 'NumberProviderUnconfiguredError';
  }
}

/** A valid E.164 number: `+`, a non-zero first digit, 7 to 15 digits in total. */
export const NUMBER_E164_RE = /^\+[1-9][0-9]{6,14}$/;
