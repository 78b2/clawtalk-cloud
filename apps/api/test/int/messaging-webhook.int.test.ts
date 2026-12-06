// Sprint 10: POST /inbox/webhooks/:channel. Signature refusal (forged, unsigned, stale), idempotency on the provider
// event id, tenant routing by the destination number, delivery-status ordering, and the `inbox.message` realtime event.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { ProviderWebhookEnvelope } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import { Subject } from 'rxjs';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { CallEvent } from '../../src/common/contracts/call-events.js';
import { signWebhook } from '../../src/modules/messaging/webhook-signature.js';
import { type AuthFixtures, type AuthTenantFixture, seedAuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const TEST_WEBHOOK_SECRET = 'test-only-messaging-webhook-secret-0123456789abcdef';
const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };
const DID_A = '+15550100';
const DID_B = '+15550200';
const CUSTOMER = '+15550199';

const sms = (over: Record<string, unknown> = {}): ProviderWebhookEnvelope => ({
  eventId: `evt-${randomUUID()}`,
  channel: 'sms',
  type: 'inbound',
  businessNumber: DID_A,
  contactNumber: CUSTOMER,
  providerMessageId: `pm-${randomUUID()}`,
  text: 'hello from the customer',
  ...over,
});

function connectSocket(baseUrl: string, token: string, ip: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(`${baseUrl}/realtime`, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { origin: TEST_WEB_ORIGIN, 'x-forwarded-for': ip },
      auth: { token },
    });
    const timer = setTimeout(() => reject(new Error('connect timeout')), 5_000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      socket.close();
      reject(err);
    });
  });
}

describeRedis('Sprint 10 messaging webhook', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let baseUrl: string;
  let fx: AuthFixtures;
  let tenantA: AuthTenantFixture;
  let tenantB: AuthTenantFixture;
  const callEvents$ = new Subject<CallEvent>();
  const sockets: Socket[] = [];
  let ipSeq = 1;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1', MESSAGING_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { CallEventSource } = await import('../../src/common/contracts/call-events.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CallEventSource)
      .useValue({ events$: callEvents$.asObservable(), liveLegs$: new Subject() })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${((app.getHttpServer() as Server).address() as { port: number }).port}`;
  }, 60_000);

  afterAll(async () => {
    for (const s of sockets) s.close();
    await app?.close();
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
    // Each tenant owns one DID: the webhook routes by the destination number.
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

  const post = (
    body: unknown,
    opts: { channel?: string; secret?: string; ts?: number; signature?: string | null; noSignature?: boolean } = {},
  ) => {
    const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = { 'x-forwarded-for': `198.51.100.${(ipSeq++ % 200) + 1}` };
    if (!opts.noSignature) {
      headers['x-azid-timestamp'] = ts;
      headers['x-azid-signature'] = opts.signature ?? signWebhook({ secret: opts.secret ?? TEST_WEBHOOK_SECRET, timestamp: ts, body });
    }
    return request(app.getHttpServer())
      .post(`/inbox/webhooks/${opts.channel ?? 'sms'}`)
      .set(headers)
      .send(body as object);
  };

  async function count(tenantId: string, table: 'conversations' | 'messages' | 'provider_events'): Promise<number> {
    const { rows } = await asOwner(owner, tenantId, (c) => c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`));
    return Number(rows[0]!.n);
  }

  async function seedOutbound(tenant: AuthTenantFixture, providerMessageId: string, status = 'QUEUED'): Promise<string> {
    const convId = randomUUID();
    const msgId = randomUUID();
    await asOwner(owner, tenant.id, async (c) => {
      await c.query(
        `INSERT INTO conversations (id, tenant_id, channel, contact_number, business_number, last_inbound_at, updated_at)
         VALUES ($1, $2, 'SMS', $3, $4, now(), now())`,
        [convId, tenant.id, CUSTOMER, tenant.id === tenantA.id ? DID_A : DID_B],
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

  it('refuses a forged signature (made with another secret) with 401 and stores nothing', async () => {
    const res = await post(sms(), { secret: 'attacker-secret-attacker-secret-attacker-0000' });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized' });
    expect(await count(tenantA.id, 'messages')).toBe(0);
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
  });

  it('refuses an unsigned request with 401 and stores nothing', async () => {
    const res = await post(sms(), { noSignature: true });
    expect(res.status).toBe(401);
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
  });

  it('refuses a stale request (valid signature, timestamp 301 seconds old) with 401', async () => {
    const res = await post(sms(), { ts: Math.floor(Date.now() / 1000) - 301 });
    expect(res.status).toBe(401);
    expect(await count(tenantA.id, 'messages')).toBe(0);
  });

  it('refuses a body changed after signing (401)', async () => {
    const body = sms();
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = signWebhook({ secret: TEST_WEBHOOK_SECRET, timestamp: ts, body });
    const res = await post({ ...body, text: 'changed in transit' }, { ts: Number(ts), signature });
    expect(res.status).toBe(401);
  });

  it('refuses a webhook for an unknown channel with 404', async () => {
    const res = await post(sms(), { channel: 'telegram' });
    expect(res.status).toBe(404);
  });

  it('refuses a body that is not a valid envelope, after the signature check passes (400)', async () => {
    const res = await post({ eventId: 'x', channel: 'sms' });
    expect(res.status).toBe(400);
  });

  it('stores a valid inbound SMS once: message, conversation (OPEN, lastInboundAt set), tenant-scoped', async () => {
    const body = sms({ text: 'please call me back' });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'accepted' });

    const { rows } = await asOwner(owner, tenantA.id, (c) =>
      c.query(
        `SELECT m.direction::text AS direction, m.status::text AS status, m.body, c.status::text AS conv_status, c.last_inbound_at, c.contact_number, c.business_number
           FROM messages m JOIN conversations c ON c.id = m.conversation_id`,
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      direction: 'INBOUND',
      status: 'RECEIVED',
      body: 'please call me back',
      conv_status: 'OPEN',
      contact_number: CUSTOMER,
      business_number: DID_A,
    });
    expect(rows[0].last_inbound_at).not.toBeNull();
    expect(await count(tenantB.id, 'messages')).toBe(0);
  });

  it('a duplicate provider event (same event id, same body) is stored once and answered as duplicate', async () => {
    const body = sms();
    expect((await post(body)).body).toEqual({ status: 'accepted' });
    expect((await post(body)).body).toEqual({ status: 'duplicate' });
    expect(await count(tenantA.id, 'messages')).toBe(1);
    expect(await count(tenantA.id, 'provider_events')).toBe(1);
  });

  it('concurrent deliveries of the same provider event store it exactly once', async () => {
    const body = sms();
    const results = await Promise.all(Array.from({ length: 6 }, () => post(body)));
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
    const statuses = results.map((r) => (r.body as { status: string }).status).sort();
    expect(statuses).toEqual(['accepted', 'duplicate', 'duplicate', 'duplicate', 'duplicate', 'duplicate']);
    expect(await count(tenantA.id, 'messages')).toBe(1);
    expect(await count(tenantA.id, 'provider_events')).toBe(1);
  });

  it('a new event id that re-uses a provider message id is not stored twice', async () => {
    const first = sms({ providerMessageId: 'pm-same' });
    expect((await post(first)).body).toEqual({ status: 'accepted' });
    expect((await post(sms({ providerMessageId: 'pm-same' }))).body).toEqual({ status: 'duplicate' });
    expect(await count(tenantA.id, 'messages')).toBe(1);
  });

  it('an inbound for an unknown destination number is ignored and stores nothing anywhere', async () => {
    const res = await post(sms({ businessNumber: '+15559999' }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ignored' });
    expect(await count(tenantA.id, 'provider_events')).toBe(0);
    expect(await count(tenantB.id, 'provider_events')).toBe(0);
  });

  it('routes by the destination number: an inbound to tenant B lands only in tenant B', async () => {
    const res = await post(sms({ businessNumber: DID_B, contactNumber: '+15550300' }));
    expect(res.body).toEqual({ status: 'accepted' });
    expect(await count(tenantB.id, 'messages')).toBe(1);
    expect(await count(tenantA.id, 'messages')).toBe(0);
  });

  it('a delivered receipt moves QUEUED to SENT to DELIVERED; a late SENT receipt does not move it back', async () => {
    const id = await seedOutbound(tenantA, 'pm-out-1', 'QUEUED');
    const status = (eventId: string, s: 'sent' | 'delivered' | 'failed') =>
      post(sms({ eventId, type: 'status', providerMessageId: 'pm-out-1', text: undefined, status: s }));

    expect((await status(`evt-${randomUUID()}`, 'sent')).body).toEqual({ status: 'accepted' });
    expect(await messageStatus(tenantA.id, id)).toBe('SENT');

    expect((await status(`evt-${randomUUID()}`, 'delivered')).body).toEqual({ status: 'accepted' });
    expect(await messageStatus(tenantA.id, id)).toBe('DELIVERED');

    expect((await status(`evt-${randomUUID()}`, 'sent')).body).toEqual({ status: 'ignored' });
    expect((await status(`evt-${randomUUID()}`, 'failed')).body).toEqual({ status: 'ignored' });
    expect(await messageStatus(tenantA.id, id)).toBe('DELIVERED');
  });

  it('a failed receipt marks the message FAILED with a short error code', async () => {
    const id = await seedOutbound(tenantA, 'pm-out-2', 'SENT');
    const res = await post(
      sms({
        eventId: `evt-${randomUUID()}`,
        type: 'status',
        providerMessageId: 'pm-out-2',
        text: undefined,
        status: 'failed',
        errorCode: 'undeliverable',
      }),
    );
    expect(res.body).toEqual({ status: 'accepted' });
    const { rows } = await asOwner(owner, tenantA.id, (c) =>
      c.query(`SELECT status::text AS status, failure_code FROM messages WHERE id = $1`, [id]),
    );
    expect(rows[0]).toEqual({ status: 'FAILED', failure_code: 'undeliverable' });
  });

  it('a receipt from tenant B cannot change tenant A message with the same provider message id', async () => {
    const id = await seedOutbound(tenantA, 'pm-shared', 'QUEUED');
    const res = await post(
      sms({
        eventId: `evt-${randomUUID()}`,
        type: 'status',
        businessNumber: DID_B,
        contactNumber: CUSTOMER,
        providerMessageId: 'pm-shared',
        text: undefined,
        status: 'failed',
        errorCode: 'x',
      }),
    );
    expect(res.body).toEqual({ status: 'ignored' });
    expect(await messageStatus(tenantA.id, id)).toBe('QUEUED');
  });

  it('a duplicate status receipt is stored once', async () => {
    await seedOutbound(tenantA, 'pm-out-3', 'QUEUED');
    const body = sms({ eventId: 'evt-status-dup', type: 'status', providerMessageId: 'pm-out-3', text: undefined, status: 'sent' });
    expect((await post(body)).body).toEqual({ status: 'accepted' });
    expect((await post(body)).body).toEqual({ status: 'duplicate' });
    expect(await count(tenantA.id, 'provider_events')).toBe(1);
  });

  it('an inbound notifies the assignee and supervisors over /realtime, never the other agent, and never carries the body', async () => {
    const ip = `198.51.100.${200 + ipSeq++}`;
    const convId = randomUUID();
    await asOwner(owner, tenantA.id, (c) =>
      c.query(
        `INSERT INTO conversations (id, tenant_id, channel, contact_number, business_number, assigned_user_id, last_inbound_at, updated_at)
         VALUES ($1, $2, 'SMS', $3, $4, $5, now(), now())`,
        [convId, tenantA.id, CUSTOMER, DID_A, tenantA.agent1.id],
      ),
    );
    const login = async (email: string) => {
      const r = await request(app.getHttpServer())
        .post('/auth/login')
        .set({ ...CSRF, 'x-forwarded-for': ip })
        .send({ email, password: fx.password });
      return (r.body as { accessToken: string }).accessToken;
    };
    const assignee = await connectSocket(baseUrl, await login(tenantA.agent1.email), ip);
    const other = await connectSocket(baseUrl, await login(tenantA.agent2.email), ip);
    const supervisor = await connectSocket(baseUrl, await login(tenantA.supervisor.email), ip);
    const otherTenant = await connectSocket(baseUrl, await login(tenantB.supervisor.email), ip);
    sockets.push(assignee, other, supervisor, otherTenant);

    const got = { assignee: [] as unknown[], other: [] as unknown[], supervisor: [] as unknown[], otherTenant: [] as unknown[] };
    assignee.on('inbox.message', (ev) => got.assignee.push(ev));
    other.on('inbox.message', (ev) => got.other.push(ev));
    supervisor.on('inbox.message', (ev) => got.supervisor.push(ev));
    otherTenant.on('inbox.message', (ev) => got.otherTenant.push(ev));

    const secretBody = 'CONFIDENTIAL-BODY-MARKER-5521';
    const res = await post(sms({ text: secretBody }));
    expect(res.body).toEqual({ status: 'accepted' });

    await waitUntil(() => got.assignee.length === 1 && got.supervisor.length === 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(got.other).toEqual([]);
    expect(got.otherTenant).toEqual([]);
    expect(got.assignee[0]).toMatchObject({
      conversationId: convId,
      direction: 'INBOUND',
      channel: 'SMS',
      status: 'RECEIVED',
      assignedUserId: tenantA.agent1.id,
    });
    expect(JSON.stringify([got.assignee, got.supervisor])).not.toContain(secretBody);
  });
});

async function waitUntil(pred: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}
