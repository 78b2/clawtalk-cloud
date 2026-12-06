// Sprint 12: POST /inbox/webhooks/vonage/events. Vonage signed webhooks (HS256 JWT over the raw body), the AZID HMAC
// as the second accepted scheme, duplicate and out-of-order events, and tenant routing by the destination number.
// The app is created with rawBody: true, the same setting main.ts needs so the payload hash can be checked.
import 'reflect-metadata';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { signWebhook } from '../../src/modules/messaging/webhook-signature.js';
import { type AuthFixtures, type AuthTenantFixture, seedAuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

const WEBHOOK_SECRET = 'test-only-messaging-webhook-secret-0123456789abcdef';
const VONAGE_SIGNATURE_SECRET = 'test-only-vonage-signature-secret-0123456789';
const VONAGE_API_KEY = 'abc12345';
const DID_A = '+15550100';
const DID_B = '+15550200';
const CUSTOMER = '+15550199';
const DID_A_DIGITS = '15550100';
const CUSTOMER_DIGITS = '15550199';
const EVENTS = '/inbox/webhooks/vonage/events';

/** An HS256 Vonage-style token over the exact raw body string. */
function vonageToken(raw: string, opts: { secret?: string; iat?: number; apiKey?: string } = {}): string {
  const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const payload = {
    iat: opts.iat ?? Math.floor(Date.now() / 1000),
    jti: randomUUID(),
    iss: 'Vonage',
    payload_hash: createHash('sha256').update(raw).digest('hex'),
    api_key: opts.apiKey ?? VONAGE_API_KEY,
  };
  const input = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
  return `${input}.${createHmac('sha256', opts.secret ?? VONAGE_SIGNATURE_SECRET)
    .update(input)
    .digest('base64url')}`;
}

const inboundSms = (over: Record<string, unknown> = {}) => ({
  message_uuid: `mu-${randomUUID()}`,
  channel: 'sms',
  message_type: 'text',
  text: 'hello from the customer',
  to: { type: 'sms', number: DID_A_DIGITS },
  from: { type: 'sms', number: CUSTOMER_DIGITS },
  timestamp: new Date().toISOString(),
  ...over,
});

describeRedis('Sprint 12 Vonage webhook', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let tenantA: AuthTenantFixture;
  let tenantB: AuthTenantFixture;
  let ipSeq = 1;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    for (const key of ['VONAGE_SIGNATURE_SECRET', 'VONAGE_API_KEY']) savedEnv[key] = process.env[key];
    applyApiTestEnv({
      REDIS_URL,
      TRUST_PROXY_HOPS: '1',
      MESSAGING_WEBHOOK_SECRET: WEBHOOK_SECRET,
      VONAGE_SIGNATURE_SECRET,
      VONAGE_API_KEY,
    });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { CallEventSource } = await import('../../src/common/contracts/call-events.js');
    const { QueuedRecoveryBoot } = await import('../../src/modules/messaging/queued-recovery.js');
    const { Subject } = await import('rxjs');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CallEventSource)
      .useValue({ events$: new Subject().asObservable(), liveLegs$: new Subject() })
      .overrideProvider(QueuedRecoveryBoot)
      .useValue({})
      .compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (redis) {
      await clearFixtureRedisKeys(redis).catch(() => undefined);
      await redis.quit().catch(() => undefined);
    }
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  beforeEach(async () => {
    await clearFixtureRedisKeys(redis);
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    tenantA = fx.A;
    tenantB = fx.B;
    await asOwner(owner, tenantA.id, (c) =>
      c.query(`INSERT INTO did_numbers (tenant_id, tenant_slug, number, enabled, updated_at) VALUES ($1, $2, $3, true, now())`, [
        tenantA.id,
        tenantA.slug,
        DID_A,
      ]),
    );
    await asOwner(owner, tenantB.id, (c) =>
      c.query(`INSERT INTO did_numbers (tenant_id, tenant_slug, number, enabled, updated_at) VALUES ($1, $2, $3, true, now())`, [
        tenantB.id,
        tenantB.slug,
        DID_B,
      ]),
    );
  });

  /** Posts the exact `raw` text. `authorization` defaults to a valid token over `raw`; `null` sends no header. */
  const post = (
    body: Record<string, unknown>,
    opts: { raw?: string; authorization?: string | null; azid?: boolean; path?: string } = {},
  ) => {
    const raw = opts.raw ?? JSON.stringify(body);
    const headers: Record<string, string> = { 'x-forwarded-for': `198.51.100.${(ipSeq++ % 200) + 1}` };
    if (opts.authorization === undefined) {
      if (opts.azid) {
        const ts = String(Math.floor(Date.now() / 1000));
        headers['x-azid-timestamp'] = ts;
        headers['x-azid-signature'] = signWebhook({ secret: WEBHOOK_SECRET, timestamp: ts, body });
      } else {
        headers.authorization = `Bearer ${vonageToken(raw)}`;
      }
    } else if (opts.authorization !== null) {
      headers.authorization = opts.authorization;
    }
    return request(app.getHttpServer())
      .post(opts.path ?? EVENTS)
      .set(headers)
      .set('Content-Type', 'application/json')
      .send(raw);
  };

  async function count(tenantId: string, table: 'conversations' | 'messages' | 'provider_events'): Promise<number> {
    const { rows } = await asOwner(owner, tenantId, (c) => c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`));
    return Number(rows[0]!.n);
  }

  async function seedOutbound(tenant: AuthTenantFixture, providerMessageId: string, status: string): Promise<string> {
    const convId = randomUUID();
    const msgId = randomUUID();
    await asOwner(owner, tenant.id, async (c) => {
      await c.query(
        `INSERT INTO conversations (id, tenant_id, channel, contact_number, business_number, last_inbound_at, updated_at)
         VALUES ($1, $2, 'SMS', $3, $4, now(), now())`,
        [convId, tenant.id, CUSTOMER, DID_A],
      );
      await c.query(
        `INSERT INTO messages (id, tenant_id, conversation_id, channel, direction, status, body, provider_message_id, updated_at)
         VALUES ($1, $2, $3, 'SMS', 'OUTBOUND', $4::"MessageStatus", 'our outbound text', $5, now())`,
        [msgId, tenant.id, convId, status, providerMessageId],
      );
    });
    return msgId;
  }

  async function messageStatus(tenantId: string, id: string): Promise<string> {
    const { rows } = await asOwner(owner, tenantId, (c) =>
      c.query<{ status: string }>(`SELECT status::text AS status FROM messages WHERE id = $1`, [id]),
    );
    return rows[0]!.status;
  }

  it('refuses an unsigned request (no Authorization and no AZID headers) with 401 and stores nothing', async () => {
    const res = await post(inboundSms(), { authorization: null });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized' });
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
  });

  it('refuses a token signed with another secret (forged) with 401', async () => {
    const body = inboundSms();
    const raw = JSON.stringify(body);
    const res = await post(body, { raw, authorization: `Bearer ${vonageToken(raw, { secret: 'attacker-secret-attacker-secret-0000' })}` });
    expect(res.status).toBe(401);
    expect(await count(tenantA.id, 'messages')).toBe(0);
  });

  it('refuses a stale token (iat 301 seconds old) with 401', async () => {
    const body = inboundSms();
    const raw = JSON.stringify(body);
    const res = await post(body, { raw, authorization: `Bearer ${vonageToken(raw, { iat: Math.floor(Date.now() / 1000) - 301 })}` });
    expect(res.status).toBe(401);
    expect(await count(tenantA.id, 'messages')).toBe(0);
  });

  it('refuses a body that changed after it was signed (401)', async () => {
    const signed = inboundSms({ text: 'signed text' });
    const tampered = { ...signed, text: 'changed in transit' };
    const res = await post(tampered, { raw: JSON.stringify(tampered), authorization: `Bearer ${vonageToken(JSON.stringify(signed))}` });
    expect(res.status).toBe(401);
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
  });

  it('refuses a Vonage token on the AZID relay route (the relay accepts only its own scheme)', async () => {
    const res = await post(inboundSms(), { path: '/inbox/webhooks/sms' });
    expect(res.status).toBe(401);
  });

  it('refuses a valid signature over a body that is not a Vonage event (400, after the signature passes)', async () => {
    const res = await post({ hello: 'world' });
    expect(res.status).toBe(400);
  });

  it('stores a signed inbound SMS once: message and conversation for tenant A, inbound, RECEIVED', async () => {
    const body = inboundSms({ message_uuid: 'mu-first', text: 'please call me back' });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'accepted' });
    const { rows } = await asOwner(owner, tenantA.id, (c) =>
      c.query(
        `SELECT m.direction::text AS direction, m.status::text AS status, m.body, m.provider_message_id, c.contact_number, c.business_number
           FROM messages m JOIN conversations c ON c.id = m.conversation_id`,
      ),
    );
    expect(rows).toEqual([
      {
        direction: 'INBOUND',
        status: 'RECEIVED',
        body: 'please call me back',
        provider_message_id: 'mu-first',
        contact_number: CUSTOMER,
        business_number: DID_A,
      },
    ]);
    expect(await count(tenantB.id, 'messages')).toBe(0);
  });

  it('a repeat of the same Vonage event is stored once and answered duplicate', async () => {
    const body = inboundSms({ message_uuid: 'mu-repeat' });
    expect((await post(body)).body).toEqual({ status: 'accepted' });
    expect((await post(body)).body).toEqual({ status: 'duplicate' });
    expect(await count(tenantA.id, 'messages')).toBe(1);
    expect(await count(tenantA.id, 'provider_events')).toBe(1);
  });

  it('concurrent deliveries of one Vonage event store it exactly once', async () => {
    const body = inboundSms({ message_uuid: 'mu-concurrent' });
    const results = await Promise.all(Array.from({ length: 5 }, () => post(body)));
    expect(results.map((r) => r.status)).toEqual(Array(5).fill(200));
    const statuses = results.map((r) => (r.body as { status: string }).status).sort();
    expect(statuses).toEqual(['accepted', 'duplicate', 'duplicate', 'duplicate', 'duplicate']);
    expect(await count(tenantA.id, 'messages')).toBe(1);
  });

  it('a delivered status moves a SENT message to DELIVERED, and a later read (same state) is ignored', async () => {
    const id = await seedOutbound(tenantA, 'mu-out-9', 'SENT');
    const status = (s: string) => ({
      message_uuid: 'mu-out-9',
      channel: 'sms',
      status: s,
      from: { type: 'sms', number: DID_A_DIGITS },
      to: { type: 'sms', number: CUSTOMER_DIGITS },
      timestamp: new Date().toISOString(),
    });
    expect((await post(status('delivered'))).body).toEqual({ status: 'accepted' });
    expect(await messageStatus(tenantA.id, id)).toBe('DELIVERED');
    expect((await post(status('read'))).body).toEqual({ status: 'ignored' });
    expect(await messageStatus(tenantA.id, id)).toBe('DELIVERED');
  });

  it('a rejected status marks the message FAILED with a short code', async () => {
    const id = await seedOutbound(tenantA, 'mu-out-10', 'SENT');
    const res = await post({
      message_uuid: 'mu-out-10',
      channel: 'sms',
      status: 'rejected',
      error: { code: '1001' },
      from: { type: 'sms', number: DID_A_DIGITS },
      to: { type: 'sms', number: CUSTOMER_DIGITS },
      timestamp: new Date().toISOString(),
    });
    expect(res.body).toEqual({ status: 'accepted' });
    const { rows } = await asOwner(owner, tenantA.id, (c) =>
      c.query(`SELECT status::text AS status, failure_code FROM messages WHERE id = $1`, [id]),
    );
    expect(rows[0]).toEqual({ status: 'FAILED', failure_code: '1001' });
  });

  it('an inbound for an unknown destination number is ignored and stores nothing', async () => {
    const res = await post(inboundSms({ to: { type: 'sms', number: '15559999' } }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ignored' });
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
    expect(await count(tenantB.id, 'provider_events')).toBe(0);
  });

  it('a channel this API does not serve is ignored with 200 (no retry storm), nothing stored', async () => {
    const res = await post(inboundSms({ channel: 'viber_service' }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ignored' });
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
  });

  it('routes by the destination number: an inbound to tenant B lands only in tenant B', async () => {
    const res = await post(inboundSms({ to: { type: 'sms', number: DID_B.slice(1) }, from: { type: 'sms', number: '15550300' } }));
    expect(res.body).toEqual({ status: 'accepted' });
    expect(await count(tenantB.id, 'messages')).toBe(1);
    expect(await count(tenantA.id, 'messages')).toBe(0);
  });

  it('accepts the AZID HMAC scheme on the Vonage route when its secret is configured', async () => {
    const res = await post(inboundSms(), { azid: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'accepted' });
  });
});
