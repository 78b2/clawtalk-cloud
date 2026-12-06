// Fixture-key cleanup for int suites that talk to the shared dev Redis. Test infrastructure only.
//
// - Rate-limit windows (`rl:*`) are flushed by SCAN: every limiter key is test-scoped while this run holds the
//   stack lock (test/int/global-setup.ts).
// - Revocation cutoffs are deleted by EXACT key only (AUTH_FIXTURE_REVOCATION_KEYS). A `revoked:` SCAN pattern
//   would also wipe the smoke suite's random `revoked:devtest-NNNNNN` keys and fail its F5 tests at random.
import type { Redis } from 'ioredis';
import { AUTH_FIXTURE_REVOCATION_KEYS } from './auth-fixtures.js';

/** `<slug>-<ext>` (SIP_USER_RE in src/common/contracts/sip-revoker.ts): no glob metacharacters possible. */
const SIP_USER = /^[a-z0-9]{3,20}-[0-9]{3,6}$/;

async function scanDel(redis: Redis, pattern: string): Promise<void> {
  if (pattern.startsWith('revoked:')) throw new Error('refusing a pattern DEL on revocation keys; delete exact keys');
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
    cursor = next;
    if (keys.length) await redis.del(...keys);
  } while (cursor !== '0');
}

/** Deletes exactly the given revocation keys (each must be a literal `revoked:<slug>-<ext>`). */
export async function delRevocationKeys(redis: Redis, keys: readonly string[] = AUTH_FIXTURE_REVOCATION_KEYS): Promise<void> {
  const prefix = 'revoked:';
  for (const k of keys) {
    if (!k.startsWith(prefix) || !SIP_USER.test(k.slice(prefix.length))) throw new Error(`not an exact revocation key: ${k}`);
  }
  if (keys.length) await redis.del(...keys);
}

/** `rl:*` plus the auth fixtures' exact revocation keys. */
export async function clearFixtureRedisKeys(redis: Redis): Promise<void> {
  await scanDel(redis, 'rl:*');
  await delRevocationKeys(redis);
}
