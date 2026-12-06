// QA gap test for the number purchase gate (Sprint 9, vault 32 D1 and D2). Real Redis: the production store takes a token
// with one atomic GETDEL, so when several orders race for one token, exactly one may consume it.
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { expect, it } from 'vitest';
import {
  ConfirmationInvalidError,
  ConfirmationTokens,
  RedisOrderTokenStore,
} from '../../src/modules/numbers/confirmation-tokens.js';
import { REDIS_URL, describeRedis } from '../helpers/env.js';

describeRedis('gap: a purchase token is consumed exactly once under concurrency (vault 32 D1, D2)', () => {
  it('five orders racing for one token: exactly one consumes it, and the other four are refused', async () => {
    // Same client options as the API (redis.module.ts): no INFO ready check, which the ACL user may not run.
    const redis = new Redis(REDIS_URL, { enableReadyCheck: false, maxRetriesPerRequest: 1 });
    try {
      const tokens = new ConfirmationTokens(new RedisOrderTokenStore(redis));
      for (let round = 0; round < 10; round++) {
        const tenant = randomUUID();
        const number = `+1555020${round}`;
        const { token } = await tokens.issue(tenant, number);

        const results = await Promise.allSettled(Array.from({ length: 5 }, () => tokens.consume(token, tenant, number)));
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        for (const r of results) {
          if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ConfirmationInvalidError);
        }
        await expect(tokens.consume(token, tenant, number)).rejects.toBeInstanceOf(ConfirmationInvalidError);
      }
    } finally {
      await redis.quit();
    }
  });
});
