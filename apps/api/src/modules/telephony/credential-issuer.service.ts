import { Inject, Injectable } from '@nestjs/common';
import type { TelephonyCredentialsResponse } from '@azidtalk/shared-types';
import { DependencyUnavailableError } from '../../common/contracts/index.js';
import { RevocationService } from '../../redis/revocation.service.js';
import { SipCredentialService } from './sip-credential.service.js';

/**
 * Largest legitimate distance of a cutoff from now: a cutoff is `revokeTime + SIP TTL`, and the env schema caps
 * the SIP TTL at 86400 s. Anything further out is corrupt, and honouring it would mint a credential that lives
 * until that far-future cutoff, so it is treated like any other bad Redis value (503, fail closed).
 */
const MAX_CUTOFF_AHEAD_SECONDS = 86_400;

/**
 * `CredentialIssuer.issueFor(sipUser)` (spec 21 WP3): reads the Revocation Cutoff and issues SIP + TURN
 * credentials whose SIP expiry is `max(now + ttl, cutoff + 1)` (D2).
 * Rejects with `DependencyUnavailableError('redis')` when Redis is down or holds a non-integer or implausible
 * cutoff (callers answer 503). Does not check who may have the credential: callers do that first.
 */
@Injectable()
export class CredentialIssuer {
  constructor(
    @Inject(SipCredentialService) private readonly credentials: SipCredentialService,
    @Inject(RevocationService) private readonly revocation: RevocationService,
  ) {}

  async issueFor(sipUser: string): Promise<TelephonyCredentialsResponse> {
    const cutoff = await this.revocation.getCutoff(sipUser);
    const now = new Date();
    if (cutoff !== null && cutoff > Math.floor(now.getTime() / 1000) + MAX_CUTOFF_AHEAD_SECONDS) {
      throw new DependencyUnavailableError('redis');
    }
    return this.credentials.issue(sipUser, now, cutoff);
  }
}
