// Spec 20 §10.2 & Spec 21 D1–D3, D12, §11.2 — Redis ACL (+get +ping), F5 revocation cutoff Lua script, and RedisRateLimiter (I).
// Every key this file writes is deleted in `finally`, because the same Redis serves the dev Kamailio.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ensureApiBuilt, postJson, startApi, type RunningApi } from '../helpers/api-process.js';
import { ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { runDevSeed } from '../helpers/dev-fixtures.js';
import {
  REDIS_API_PASSWORD,
  REDIS_KAMAILIO_PASSWORD,
  REDIS_URL,
  TEST_DATABASE_MIGRATE_URL,
  apiTestEnv,
  describeRedis,
} from '../helpers/env.js';
import { Resp, errText, isErr } from '../helpers/resp.js';

async function asApi(): Promise<Resp> {
  const r = await Resp.fromUrl(REDIS_URL);
  const auth = await r.cmd('AUTH', 'azid_api', REDIS_API_PASSWORD);
  if (auth !== 'OK') {
    r.close();
    throw new Error(`AUTH azid_api failed: ${errText(auth)}`);
  }
  return r;
}

describeRedis('2 / 3 Redis ACL (D3, D8)', () => {
  it('`azid_api` can SET and GET', async () => {
    const r = await asApi();
    const key = `azid:acltest:${randomBytes(4).toString('hex')}`;
    try {
      expect(await r.cmd('SET', key, 'v1', 'EX', '60')).toBe('OK');
      expect(await r.cmd('GET', key)).toBe('v1');
    } finally {
      await r.cmd('DEL', key);
      r.close();
    }
  });

  it('3 (D3): the default user, with Kamailio’s password, can run `GET revoked:x` and `PING`, while `EXISTS`, `SET`, `KEYS`, `CONFIG`, and `GET other:x` all return NOPERM', async () => {
    const r = await Resp.fromUrl(REDIS_URL);
    try {
      expect(await r.cmd('AUTH', REDIS_KAMAILIO_PASSWORD)).toBe('OK');
      expect(await r.cmd('PING')).toBe('PONG');
      expect(await r.cmd('GET', 'revoked:x')).toBeNull();
      const denied: Array<[string, string[]]> = [
        ['EXISTS', ['EXISTS', 'revoked:x']],
        ['SET', ['SET', 'revoked:x', '1']],
        ['KEYS', ['KEYS', '*']],
        ['CONFIG', ['CONFIG', 'GET', 'requirepass']],
        ['GET other:x', ['GET', 'other:x']],
        ['DEL', ['DEL', 'revoked:x']],
        ['ACL', ['ACL', 'LIST']],
      ];
      for (const [label, cmd] of denied) {
        const v = await r.cmd(...cmd);
        expect(isErr(v), `${label} was allowed: ${JSON.stringify(v)}`).toBe(true);
        expect(errText(v), label).toMatch(/^NOPERM/);
      }
    } finally {
      r.close();
    }
  });

  it('with no auth, the reply is NOAUTH', async () => {
    const r = await Resp.fromUrl(REDIS_URL);
    try {
      for (const cmd of [['PING'], ['GET', 'revoked:x'], ['GET', 'x']]) {
        const v = await r.cmd(...cmd);
        expect(errText(v), cmd.join(' ')).toMatch(/^NOAUTH/);
      }
      expect(errText(await r.cmd('AUTH', REDIS_API_PASSWORD))).toMatch(/^WRONGPASS/);
      expect(errText(await r.cmd('AUTH', 'azid_api', REDIS_KAMAILIO_PASSWORD))).toMatch(/^WRONGPASS/);
    } finally {
      r.close();
    }
  });
});

describeRedis('3 F5 revocation cutoff (D1, D2)', () => {
  const TTL = 600;
  let owner: PgPool;
  let api: RunningApi;

  beforeAll(async () => {
    await ensureApiBuilt();
    owner = ownerPool();
    await resetDb(owner);
    const seed = await runDevSeed(TEST_DATABASE_MIGRATE_URL);
    if (seed.code !== 0) throw new Error(`db:seed:dev failed:\n${seed.output}`);
    api = await startApi(apiTestEnv({ DEV_CREDENTIALS_ENABLED: 'true', REDIS_URL, SIP_CREDENTIAL_TTL_SECONDS: String(TTL) }));
  }, 320_000);

  afterAll(async () => {
    await api?.stop();
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  it('sets `revoked:devtest-1001` to cutoff = now+ttl (EXAT cutoff+60), never lowers an existing higher cutoff, and issuer beats cutoff', async () => {
    const r = await asApi();
    try {
      await r.cmd('DEL', 'revoked:devtest-1001');
      const before = Math.floor(Date.now() / 1000);
      const res = await postJson(`${api.base}/dev/telephony/revoke`, { tenantSlug: 'devtest', extension: '1001' });
      const after = Math.floor(Date.now() / 1000);
      expect(res.status, res.body).toBe(204);
      expect(res.body).toBe('');

      const cutoff = Number(await r.cmd('GET', 'revoked:devtest-1001'));
      expect(cutoff).toBeGreaterThanOrEqual(before + TTL);
      expect(cutoff).toBeLessThanOrEqual(after + TTL);
      const ttl = await r.cmd('TTL', 'revoked:devtest-1001');
      expect(typeof ttl).toBe('number');
      expect(ttl as number).toBeGreaterThan(TTL);
      expect(ttl as number).toBeLessThanOrEqual(TTL + 65);
      expect(await r.cmd('EXISTS', 'revoked:devother-1001')).toBe(0);

      // Same-second / post-revoke credential issued for devtest-1001 gets expiry > cutoff (D2).
      const credRes = await postJson(`${api.base}/dev/telephony/credentials`, { tenantSlug: 'devtest', extension: '1001' });
      expect(credRes.status, credRes.body).toBe(200);
      const credBody = JSON.parse(credRes.body) as { sip: { username: string } };
      expect(Number(credBody.sip.username.split(':')[0])).toBeGreaterThan(cutoff);

      // Monotonicity (D1) + L4: under a higher stored cutoff a revoke never lowers it AND still raises it, to
      // higher + 1: a credential issued after that cutoff (expiry higher + 1, D2) must be blocked by this revoke too.
      const higherCutoff = cutoff + 10_000;
      await r.cmd('SET', 'revoked:devtest-1001', String(higherCutoff), 'EX', '120');
      const res2 = await postJson(`${api.base}/dev/telephony/revoke`, { tenantSlug: 'devtest', extension: '1001' });
      expect(res2.status).toBe(204);
      expect(Number(await r.cmd('GET', 'revoked:devtest-1001'))).toBe(higherCutoff + 1);
      const ttl2 = (await r.cmd('TTL', 'revoked:devtest-1001')) as number;
      expect(ttl2, 'EXAT follows the raised cutoff').toBeGreaterThan(higherCutoff + 1 - Math.floor(Date.now() / 1000));
    } finally {
      await r.cmd('DEL', 'revoked:devtest-1001');
      r.close();
    }
  });

  // L4: two revokes in the same second. Before the fix the second computed the same `now + ttl`, left the cutoff
  // unchanged, and a credential issued between them (expiry cutoff + 1, D2) survived the second revoke.
  it('L4: two revokes in the same second raise the cutoff both times, and a credential issued between them is blocked by the second', async () => {
    const r = await asApi();
    try {
      await r.cmd('DEL', 'revoked:devtest-1002');
      // Start right after a second boundary so both revokes land in the same wall-clock second.
      await new Promise((res) => setTimeout(res, 1000 - (Date.now() % 1000) + 5));
      const second = Math.floor(Date.now() / 1000);
      const revoke = () => postJson(`${api.base}/dev/telephony/revoke`, { tenantSlug: 'devtest', extension: '1002' });
      expect((await revoke()).status).toBe(204);
      const first = Number(await r.cmd('GET', 'revoked:devtest-1002'));
      const credRes = await postJson(`${api.base}/dev/telephony/credentials`, { tenantSlug: 'devtest', extension: '1002' });
      expect(credRes.status, credRes.body).toBe(200);
      const between = Number((JSON.parse(credRes.body) as { sip: { username: string } }).sip.username.split(':')[0]);
      expect(between, 'D2: issued after the first revoke').toBe(first + 1);
      expect((await revoke()).status).toBe(204);
      const secondCutoff = Number(await r.cmd('GET', 'revoked:devtest-1002'));
      const sameSecond = Math.floor(Date.now() / 1000) === second;
      expect(sameSecond, 'precondition: both revokes ran within one second (rerun if the machine is very slow)').toBe(true);
      expect(first).toBe(second + TTL);
      expect(secondCutoff, 'the second revoke raised the cutoff').toBeGreaterThan(first);
      expect(secondCutoff).toBe(first + 1);
      // Kamailio refuses expiry <= cutoff: the in-between credential is now revoked.
      expect(between).toBeLessThanOrEqual(secondCutoff);
    } finally {
      await r.cmd('DEL', 'revoked:devtest-1002');
      r.close();
    }
  });

  it('RedisRateLimiter Lua script enforces fixed windows and fails closed when Redis is unreachable', async () => {
    const RedisMod = await import('ioredis');
    const RedisCtor = RedisMod.Redis;
    const { RedisRateLimiter } = await import('../../src/redis/redis-rate-limiter.js');
    const { DependencyUnavailableError } = await import('../../src/common/contracts/index.js');

    const client = new RedisCtor(REDIS_URL);
    const limiter = new RedisRateLimiter(client);
    const rule = { name: `test:${randomBytes(4).toString('hex')}`, limit: 2, windowSeconds: 60 };
    const key = '127.0.0.1';
    try {
      expect(await limiter.peek(rule, key)).toMatchObject({ allowed: true, count: 0 });
      expect(await limiter.consume(rule, key)).toMatchObject({ allowed: true, count: 1 });
      expect(await limiter.peek(rule, key)).toMatchObject({ allowed: true, count: 1 });
      expect(await limiter.consume(rule, key)).toMatchObject({ allowed: true, count: 2 });
      expect(await limiter.peek(rule, key)).toMatchObject({ allowed: false, count: 2 });
      const blocked = await limiter.consume(rule, key);
      expect(blocked.allowed).toBe(false);
      if (!blocked.allowed) expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    } finally {
      await client.del(`rl:${rule.name}:${key}`).catch(() => undefined);
      await client.quit().catch(() => undefined);
    }

    const downClient = new RedisCtor('redis://127.0.0.1:1', { maxRetriesPerRequest: 0, retryStrategy: () => null, lazyConnect: true });
    const downLimiter = new RedisRateLimiter(downClient);
    await expect(downLimiter.consume(rule, key)).rejects.toBeInstanceOf(DependencyUnavailableError);
    downClient.disconnect();
  });
});
