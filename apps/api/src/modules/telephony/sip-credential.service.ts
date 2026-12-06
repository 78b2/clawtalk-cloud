import { createHmac } from 'node:crypto';
import type { TelephonyCredentialsResponse } from '@azidtalk/shared-types';

export interface SipCredentialServiceOptions {
  kamailioAuthSecret: string;
  turnAuthSecret: string;
  ttlSeconds: number;
  turnTtlSeconds: number;
  sipDomain: string;
  wssUrl: string;
  turnUrls: readonly string[];
}

function hmacSha1Base64(secret: string, value: string): string {
  return createHmac('sha1', secret).update(value).digest('base64');
}

/**
 * Pure ephemeral SIP and TURN credential generator (spec 20 D7, spec 21 D2/D5/§6).
 * Performs no I/O and never reads the wall clock.
 */
export class SipCredentialService {
  constructor(private readonly opts: SipCredentialServiceOptions) {}

  issue(sipUser: string, now: Date, cutoff?: number | null): TelephonyCredentialsResponse {
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const minFromCutoff = cutoff !== undefined && cutoff !== null ? cutoff + 1 : 0;
    const sipExpiry = Math.max(nowSeconds + this.opts.ttlSeconds, minFromCutoff);
    const turnExpiry = nowSeconds + this.opts.turnTtlSeconds;
    const refreshAtSeconds = nowSeconds + Math.floor(0.8 * this.opts.ttlSeconds);

    const sipUsername = `${sipExpiry}:${sipUser}`;
    const turnUsername = `${turnExpiry}:${sipUser}`;

    return {
      sip: {
        username: sipUsername,
        password: hmacSha1Base64(this.opts.kamailioAuthSecret, sipUsername),
        uri: `sip:${sipUser}@${this.opts.sipDomain}`,
        wsServer: this.opts.wssUrl,
        realm: this.opts.sipDomain,
      },
      turn: {
        urls: [...this.opts.turnUrls],
        username: turnUsername,
        credential: hmacSha1Base64(this.opts.turnAuthSecret, turnUsername),
      },
      ttlSeconds: this.opts.ttlSeconds,
      expiresAt: new Date(sipExpiry * 1000).toISOString(),
      turnExpiresAt: new Date(turnExpiry * 1000).toISOString(),
      refreshAt: new Date(refreshAtSeconds * 1000).toISOString(),
    };
  }
}
