/**
 * Spend cap rule (Sprint 9, vault 31). A tenant with a cap set may not place new OUTBOUND calls once the amount it owes
 * (the RECEIVABLE balance) reaches the cap. `assertCanPlaceOutbound` is the entry point for the telephony code; it is
 * not wired into the live call path in Sprint 9 (follow-up, see the vault note).
 */

export class SpendCapReachedError extends Error {
  readonly code = 'spend_cap_reached';

  constructor(message = 'Outbound calls are refused: the spend cap has been reached') {
    super(message);
    this.name = 'SpendCapReachedError';
  }
}

/** `capMinor` null means no cap. A cap of zero blocks outbound from the start. Inclusive: owed equal to the cap is blocked. */
export function isOutboundBlocked(capMinor: bigint | null, owedMinor: bigint): boolean {
  return capMinor !== null && owedMinor >= capMinor;
}
