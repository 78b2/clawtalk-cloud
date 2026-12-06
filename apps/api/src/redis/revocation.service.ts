import { Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { DependencyUnavailableError, SIP_USER_RE, SipRevoker } from '../common/contracts/index.js';

// Only ever raises the cutoff. When a cutoff already exists and the candidate is not above it, the cutoff still
// moves to cur+1 (L4): a credential issued after the previous revoke has expiry cur+1 (D2), so a second revoke in
// the same second (or under a higher stored cutoff) must block it too.
const REVOKE_LUA = `
local cur = tonumber(redis.call('GET', KEYS[1])) or 0
local candidate = tonumber(ARGV[1])
local cutoff = candidate
if cur > 0 and candidate <= cur then
  cutoff = cur + 1
end
redis.call('SET', KEYS[1], tostring(cutoff), 'EXAT', cutoff + 60)
return cutoff
`;

const CUTOFF_DIGITS_RE = /^[0-9]{1,12}$/;

/**
 * Redis revocation cutoff adapter implementing `SipRevoker` (spec 21 D1–D3).
 * Strictly raises `revoked:<sipUser>` on every revoke (to `max(now+ttl, cur+1)`), so every credential issued
 * before the revoke fails with 403 while fresh ones succeed.
 */
@Injectable()
export class RevocationService extends SipRevoker {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds: number,
  ) {
    super();
  }

  private assertSipUser(sipUser: string): void {
    if (!SIP_USER_RE.test(sipUser)) {
      throw new TypeError('sipUser must match <slug>-<extension>'); // never echo the input
    }
  }

  override async revoke(sipUser: string): Promise<number> {
    this.assertSipUser(sipUser);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const candidateCutoff = nowSeconds + this.ttlSeconds;
    try {
      const result = await this.redis.eval(REVOKE_LUA, 1, `revoked:${sipUser}`, String(candidateCutoff));
      const cutoff = Number(result);
      if (!Number.isFinite(cutoff) || cutoff <= 0) {
        throw new Error(`Unexpected Lua cutoff reply: ${String(result)}`);
      }
      return cutoff;
    } catch (err) {
      if (err instanceof DependencyUnavailableError) throw err;
      throw new DependencyUnavailableError('redis', { cause: err });
    }
  }

  async getCutoff(sipUser: string): Promise<number | null> {
    this.assertSipUser(sipUser);
    let raw: string | null;
    try {
      raw = await this.redis.get(`revoked:${sipUser}`);
    } catch (err) {
      throw new DependencyUnavailableError('redis', { cause: err });
    }
    if (raw === null) return null;
    if (!CUTOFF_DIGITS_RE.test(raw)) {
      throw new DependencyUnavailableError('redis');
    }
    return Number(raw);
  }
}
