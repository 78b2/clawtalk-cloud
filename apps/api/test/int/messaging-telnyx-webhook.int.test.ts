// Sprint 12 (Telnyx): POST /inbox/webhooks/telnyx/events. Telnyx Ed25519 signatures over `telnyx-timestamp|raw body`,
// a 300 s freshness window, duplicate and out-of-order events, tenant routing by the destination number, and receipts that
// move a message forward only. The app is created with rawBody: true, the setting main.ts needs for signature checks.
import 'reflect-metadata';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { signWebhook } from '../../src/modules/messaging/webhook-signature.js';
import { type AuthFixtures, type AuthTenantFixture, seedAuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const WEBHOOK_SECRET = 'test-only-messaging-webhook-secret-0123456789abcdef';
const pair = generateKeyPairSync('ed25519');
const TELNYX_PUBLIC_KEY = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
const attacker = generateKeyPairSync('ed25519');
const DID_A = '+15550100';
const DID_B = '+15550200';
const CUSTOMER = '+15550199';
const EVENTS = '/inbox/webhooks/telnyx/events';

/** Telnyx's scheme: Ed25519 over `<timestamp>|<raw body>`, base64, with the timestamp in Unix seconds. */
function telnyxHeaders(raw: string, opts: { key?: typeof pair.privateKey; timestamp?: number } = {}) {
  const timestamp = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.concat([Buffer.from(`${timestamp}|`), Buffer.from(raw, 'utf8')]), opts.key ?? pair.privateKey);
  return { 'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': signature.toString('base64') };
}

/** An inbound message event. `to[0]` is our DID, `from` is the customer. */
const inboundEvent = (over: { id?: string; type?: string; text?: string; to?: string } = {}) => ({
  data: {
    record_type: 'event',
    event_type: 'message.received',
    id: over.id ?? `evt-${randomUUID()}`,
    occurred_at: new Date().toISOString(),
    payload: {
      id: `msg-in-${randomUUID()}`,
      direction: 'inbound',
      type: over.type ?? 'SMS',
      from: { phone_number: CUSTOMER, carrier: 'T-Mobile USA', line_type: 'long_code' },
      to: [{ phone_number: over.to ?? DID_A, status: 'webhook_delivered' }],
      text: over.text ?? 'please call me back',
      errors: [],
    },
  },
  meta: { attempt: 1 },
});

/** A receipt for one of our messages. `from` is our DID, `to[0]` is the customer. */
const receiptEvent = (
  eventType: string,
  providerMessageId: string,
  toStatus: string,
  errors: Array<{ code: string }> = [],
  id?: string,
) => ({
  data: {
    record_type: 'event',
    event_type: eventType,
    id: id ?? `evt-${randomUUID()}`,
    occurred_at: new Date().toISOString(),
    payload: {
      id: providerMessageId,
      direction: 'outbound',
      type: 'SMS',
      from: { phone_number: DID_A, carrier: 'Telnyx' },
      to: [{ phone_number: CUSTOMER, status: toStatus }],
      errors,
    },
  },
  meta: { attempt: 1 },
});

describeRedis('Sprint 12 Telnyx webhook', () => {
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
    for (const key of ['TELNYX_PUBLIC_KEY', 'MESSAGING_PROVIDER']) savedEnv[key] = process.env[key];
    applyApiTestEnv({
      REDIS_URL,
      TRUST_PROXY_HOPS: '1',
      MESSAGING_WEBHOOK_SECRET: WEBHOOK_SECRET,
      TELNYX_PUBLIC_KEY,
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

  /** Posts the exact `raw` text with Telnyx headers. Pass `headers` to override (or `{}` to send none). */
  const post = (body: unknown, opts: { raw?: string; headers?: Record<string, string>; path?: string } = {}) => {
    const raw = opts.raw ?? JSON.stringify(body);
    const headers: Record<string, string> = {
      'x-forwarded-for': `198.51.100.${(ipSeq++ % 200) + 1}`,
      ...(opts.headers ?? telnyxHeaders(raw)),
    };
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

  /** An outbound SMS already SENT with a Telnyx message id, as the dispatcher leaves it. */
  async function seedSent(providerMessageId: string): Promise<string> {
    const convId = randomUUID();
    const msgId = randomUUID();
    await asOwner(owner, tenantA.id, async (c) => {
      await c.query(
        `INSERT INTO conversations (id, tenant_id, channel, contact_number, business_number, last_inbound_at, updated_at)
         VALUES ($1, $2, 'SMS', $3, $4, now(), now())`,
        [convId, tenantA.id, CUSTOMER, DID_A],
      );
      await c.query(
        `INSERT INTO messages (id, tenant_id, conversation_id, channel, direction, status, body, provider_message_id, updated_at)
         VALUES ($1, $2, $3, 'SMS', 'OUTBOUND', 'SENT'::"MessageStatus", 'our outbound text', $4, now())`,
        [msgId, tenantA.id, convId, providerMessageId],
      );
    });
    return msgId;
  }

  async function messageRow(tenantId: string, id: string): Promise<{ status: string; failure_code: string | null }> {
    const { rows } = await asOwner(owner, tenantId, (c) =>
      c.query<{ status: string; failure_code: string | null }>(`SELECT status::text AS status, failure_code FROM messages WHERE id = $1`, [
        id,
      ]),
    );
    return rows[0]!;
  }

  it('refuses an unsigned request (no Telnyx headers) with 401 and stores nothing', async () => {
    const res = await post(inboundEvent(), { headers: {} });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized' });
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
  });

  it('refuses a request signed with another key (forged) with 401', async () => {
    const body = inboundEvent();
    const raw = JSON.stringify(body);
    const res = await post(body, { raw, headers: telnyxHeaders(raw, { key: attacker.privateKey }) });
    expect(res.status).toBe(401);
    expect(await count(tenantA.id, 'messages')).toBe(0);
  });

  it('refuses a correctly signed request older than 300 seconds (stale) with 401', async () => {
    const body = inboundEvent();
    const raw = JSON.stringify(body);
    const res = await post(body, { raw, headers: telnyxHeaders(raw, { timestamp: Math.floor(Date.now() / 1000) - 301 }) });
    expect(res.status).toBe(401);
    expect(await count(tenantA.id, 'messages')).toBe(0);
  });

  it('refuses a body that changed after it was signed (401)', async () => {
    const signed = inboundEvent({ text: 'signed text' });
    const tampered = { ...signed, data: { ...signed.data, payload: { ...signed.data.payload, text: 'changed in transit' } } };
    const res = await post(tampered, { raw: JSON.stringify(tampered), headers: telnyxHeaders(JSON.stringify(signed)) });
    expect(res.status).toBe(401);
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
  });

  it('refuses the AZID relay HMAC on the Telnyx route (the route accepts only Telnyx signatures)', async () => {
    const body = inboundEvent();
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await post(body, {
      headers: { 'x-azid-timestamp': ts, 'x-azid-signature': signWebhook({ secret: WEBHOOK_SECRET, timestamp: ts, body }) },
    });
    expect(res.status).toBe(401);
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
  });

  it('refuses a request with a valid signature over a body that is not a Telnyx event (400)', async () => {
    const res = await post({ hello: 'world' });
    expect(res.status).toBe(400);
  });

  it('stores a signed inbound SMS once: a conversation and a RECEIVED inbound message for tenant A only', async () => {
    const body = inboundEvent({ id: 'evt-first', text: 'please call me back' });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'accepted' });
    const { rows } = await asOwner(owner, tenantA.id, (c) =>
      c.query(
        `SELECT m.direction::text AS direction, m.status::text AS status, m.body, m.provider_message_id, c.contact_number, c.business_number, c.channel::text AS channel
           FROM messages m JOIN conversations c ON c.id = m.conversation_id`,
      ),
    );
    expect(rows).toEqual([
      {
        direction: 'INBOUND',
        status: 'RECEIVED',
        body: 'please call me back',
        provider_message_id: body.data.payload.id,
        contact_number: CUSTOMER,
        business_number: DID_A,
        channel: 'SMS',
      },
    ]);
    expect(await count(tenantB.id, 'messages')).toBe(0);
  });

  it('a repeat of the same Telnyx event id is stored once and answered duplicate', async () => {
    const body = inboundEvent({ id: 'evt-repeat' });
    expect((await post(body)).body).toEqual({ status: 'accepted' });
    expect((await post(body)).body).toEqual({ status: 'duplicate' });
    expect(await count(tenantA.id, 'messages')).toBe(1);
    expect(await count(tenantA.id, 'provider_events')).toBe(1);
  });

  it('stores an inbound WhatsApp message on the whatsapp channel, which opens the 24-hour window', async () => {
    const body = inboundEvent({ type: 'WHATSAPP', text: 'hi from whatsapp' });
    expect((await post(body)).body).toEqual({ status: 'accepted' });
    const { rows } = await asOwner(owner, tenantA.id, (c) =>
      c.query<{ channel: string; last_inbound_at: Date | null }>(`SELECT channel::text AS channel, last_inbound_at FROM conversations`),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.channel).toBe('WHATSAPP');
    expect(rows[0]!.last_inbound_at).not.toBeNull();
  });

  it('answers ignored for a DID nobody owns, and stores nothing', async () => {
    const res = await post(inboundEvent({ to: '+15559999' }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ignored' });
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
    expect(await count(tenantB.id, 'provider_events')).toBe(0);
  });

  it('answers ignored for an MMS event, which this API does not serve', async () => {
    const res = await post(inboundEvent({ type: 'MMS' }));
    expect(res.body).toEqual({ status: 'ignored' });
    expect(await count(tenantA.id, 'messages')).toBe(0);
  });

  it('a delivered receipt moves a SENT message to DELIVERED, once', async () => {
    const msgId = await seedSent('telnyx-msg-1');
    const body = receiptEvent('message.finalized', 'telnyx-msg-1', 'delivered', [], 'evt-delivered');
    expect((await post(body)).body).toEqual({ status: 'accepted' });
    expect((await messageRow(tenantA.id, msgId)).status).toBe('DELIVERED');
    expect((await post(body)).body).toEqual({ status: 'duplicate' });
  });

  it('a late sent receipt after delivered is ignored and the message stays DELIVERED (out of order)', async () => {
    const msgId = await seedSent('telnyx-msg-2');
    expect((await post(receiptEvent('message.finalized', 'telnyx-msg-2', 'delivered'))).body).toEqual({ status: 'accepted' });
    expect((await post(receiptEvent('message.sent', 'telnyx-msg-2', 'sent'))).body).toEqual({ status: 'ignored' });
    expect((await messageRow(tenantA.id, msgId)).status).toBe('DELIVERED');
  });

  it('a sending_failed receipt moves the message to FAILED and records the Telnyx error code', async () => {
    const msgId = await seedSent('telnyx-msg-3');
    const body = receiptEvent('message.finalized', 'telnyx-msg-3', 'sending_failed', [{ code: '40300' }]);
    expect((await post(body)).body).toEqual({ status: 'accepted' });
    expect(await messageRow(tenantA.id, msgId)).toEqual({ status: 'FAILED', failure_code: '40300' });
  });

  it('a receipt for a message this API never sent is ignored, and nothing changes', async () => {
    const res = await post(receiptEvent('message.finalized', 'telnyx-unknown', 'delivered'));
    expect(res.body).toEqual({ status: 'ignored' });
  });
});
