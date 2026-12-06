// Sprint 9 purchase gate: the single-use, number- and tenant-bound, 5-minute confirmation token.
import { createHash, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import {
  CONFIRMATION_TTL_SECONDS,
  ConfirmationInvalidError,
  ConfirmationRequiredError,
  ConfirmationTokens,
  MemoryOrderTokenStore,
  RedisOrderTokenStore,
} from '../../src/modules/numbers/confirmation-tokens.js';

const NUMBER = '+15550100';
const OTHER_NUMBER = '+15550101';

function setup() {
  let now = 1_800_000_000_000;
  const clock = () => now;
  const store = new MemoryOrderTokenStore(clock);
  const tokens = new ConfirmationTokens(store, clock);
  return {
    store,
    tokens,
    tenant: randomUUID(),
    otherTenant: randomUUID(),
    advance: (ms: number) => {
      now += ms;
    },
    at: () => now,
  };
}

describe('purchase confirmation token (Sprint 9)', () => {
  it('a missing or empty token is refused with ConfirmationRequiredError', async () => {
    const { tokens, tenant } = setup();
    await expect(tokens.consume(undefined, tenant, NUMBER)).rejects.toBeInstanceOf(ConfirmationRequiredError);
    await expect(tokens.consume(null, tenant, NUMBER)).rejects.toBeInstanceOf(ConfirmationRequiredError);
    await expect(tokens.consume('', tenant, NUMBER)).rejects.toBeInstanceOf(ConfirmationRequiredError);
  });

  it('a token from a preview is accepted for its own tenant and number', async () => {
    const { tokens, tenant } = setup();
    const { token } = await tokens.issue(tenant, NUMBER);
    await expect(tokens.consume(token, tenant, NUMBER)).resolves.toBeUndefined();
  });

  it('a token is single use: the second use is refused', async () => {
    const { tokens, tenant } = setup();
    const { token } = await tokens.issue(tenant, NUMBER);
    await tokens.consume(token, tenant, NUMBER);
    await expect(tokens.consume(token, tenant, NUMBER)).rejects.toBeInstanceOf(ConfirmationInvalidError);
  });

  it('a token is bound to its number: another number is refused, and that attempt burns the token', async () => {
    const { tokens, tenant } = setup();
    const { token } = await tokens.issue(tenant, NUMBER);
    await expect(tokens.consume(token, tenant, OTHER_NUMBER)).rejects.toBeInstanceOf(ConfirmationInvalidError);
    await expect(tokens.consume(token, tenant, NUMBER)).rejects.toBeInstanceOf(ConfirmationInvalidError);
  });

  it('a token is bound to its tenant: another tenant is refused, and that attempt burns the token', async () => {
    const { tokens, tenant, otherTenant } = setup();
    const { token } = await tokens.issue(tenant, NUMBER);
    await expect(tokens.consume(token, otherTenant, NUMBER)).rejects.toBeInstanceOf(ConfirmationInvalidError);
    await expect(tokens.consume(token, tenant, NUMBER)).rejects.toBeInstanceOf(ConfirmationInvalidError);
  });

  it('an unknown or malformed token is refused', async () => {
    const { tokens, tenant } = setup();
    await expect(tokens.consume('not-a-token-we-issued', tenant, NUMBER)).rejects.toBeInstanceOf(ConfirmationInvalidError);
    await expect(tokens.consume('x'.repeat(4096), tenant, NUMBER)).rejects.toBeInstanceOf(ConfirmationInvalidError);
  });

  it(`a token expires after ${CONFIRMATION_TTL_SECONDS} seconds (5 minutes)`, async () => {
    expect(CONFIRMATION_TTL_SECONDS).toBe(300);
    const fresh = setup();
    const issued = await fresh.tokens.issue(fresh.tenant, NUMBER);
    fresh.advance(299_000);
    await expect(fresh.tokens.consume(issued.token, fresh.tenant, NUMBER)).resolves.toBeUndefined();

    const stale = setup();
    const old = await stale.tokens.issue(stale.tenant, NUMBER);
    stale.advance(300_000);
    await expect(stale.tokens.consume(old.token, stale.tenant, NUMBER)).rejects.toBeInstanceOf(ConfirmationInvalidError);
  });

  it('the issued expiry is exactly five minutes after issue, on the injected clock', async () => {
    const { tokens, tenant, at } = setup();
    const issuedAt = at();
    const { expiresAt } = await tokens.issue(tenant, NUMBER);
    expect(Date.parse(expiresAt) - issuedAt).toBe(300_000);
  });

  it('the store keeps only the SHA-256 of the token, never the token itself', async () => {
    const { tokens, store, tenant } = setup();
    const { token } = await tokens.issue(tenant, NUMBER);
    const digest = createHash('sha256').update(token).digest('hex');
    const keys = store.keys();
    expect(keys).toEqual([`numbers:order-token:${digest}`]);
    expect(keys.join(' ')).not.toContain(token);
  });

  it('tokens are 256-bit random values, unique per issue', async () => {
    const { tokens, tenant } = setup();
    const a = (await tokens.issue(tenant, NUMBER)).token;
    const b = (await tokens.issue(tenant, NUMBER)).token;
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  });

  it('the Redis adapter stores with a 300 s TTL and takes a value with an atomic GETDEL', async () => {
    const redis = { set: vi.fn(async () => 'OK'), getdel: vi.fn(async () => null) };
    const store = new RedisOrderTokenStore(redis as unknown as Redis);
    await store.put('numbers:order-token:abc', '{"tenantId":"x"}', CONFIRMATION_TTL_SECONDS);
    expect(redis.set).toHaveBeenCalledWith('numbers:order-token:abc', '{"tenantId":"x"}', 'EX', 300);
    await store.take('numbers:order-token:abc');
    expect(redis.getdel).toHaveBeenCalledWith('numbers:order-token:abc');
  });
});
