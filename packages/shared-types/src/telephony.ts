/**
 * `GET /telephony/credentials` (bearer) and the dev issuer, which returns the same shape (spec 21 §6, D1-D5).
 * Errors: 404 `no_extension`, 401, 403 `account_disabled`, 503 `unavailable`.
 */
export interface SipCredentials {
  /** `<expiry unix seconds>:<slug>-<ext>` (ADR-0002, `username_format=1`). */
  readonly username: string;
  readonly password: string;
  /** `sip:<slug>-<ext>@<SIP_DOMAIN>`. */
  readonly uri: string;
  /** `SIP_WSS_URL`, e.g. `wss://localhost:7443`. */
  readonly wsServer: string;
  /** `SIP_DOMAIN`. */
  readonly realm: string;
}

export interface TurnCredentials {
  readonly urls: readonly string[];
  /** `<turn expiry unix seconds>:<slug>-<ext>`; TURN has its own TTL (D5). */
  readonly username: string;
  readonly credential: string;
}

export interface TelephonyCredentialsResponse {
  readonly sip: SipCredentials;
  readonly turn: TurnCredentials;
  /** `SIP_CREDENTIAL_TTL_SECONDS` (3600 by default). */
  readonly ttlSeconds: number;
  /** ISO-8601 expiry of the SIP credential. */
  readonly expiresAt: string;
  /** ISO-8601 expiry of the TURN credential. */
  readonly turnExpiresAt: string;
  /** ISO-8601: when the Softphone should fetch new credentials (80 % of the SIP TTL). */
  readonly refreshAt: string;
}
