// Sprint 10: the inbox REST API (GET/POST/PATCH under /inbox). Visibility by role and assignment, tenant isolation,
// the WhatsApp 24-hour rule, the closed template list, queued sends with provider callbacks, and closing/reopening.
// Provider sends go to the in-memory test doubles through the MessagingProviders port; nothing leaves the process.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { ConversationRecord, MessageRecord } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import { Subject } from 'rxjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CallEvent } from '../../src/common/contracts/call-events.js';
import { signWebhook } from '../../src/modules/messaging/webhook-signature.js';
import { type AuthFixtures, type AuthTenantFixture, seedAuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const WEBHOOK_SECRET = 'test-only-messaging-webhook-secret-0123456789abcdef';
const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };
const DID_A = '+15550100';
const HOUR = 3_600_000;

interface SeedConv {
  channel?: 'SMS' | 'WHATSAPP';
  contact: string;
  assigned?: string | null;
  /** Hours since the customer's last inbound message; null = never wrote. */
  lastInboundHoursAgo?: number | null;
  tenant?: AuthTenantFixture;
}

describeRedis('Sprint 10 inbox REST API', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let A: AuthTenantFixture;
  let B: AuthTenantFixture;
  let smsDouble: import('../../src/modules/messaging/in-memory-provider.js').InMemoryMessagingProvider;
  let waDouble: import('../../src/modules/messaging/in-memory-provider.js').InMemoryMessagingProvider;
  let dispatcher: import('../../src/modules/messaging/message-dispatcher.js').MessageDispatcher;
  let ipSeq = 1;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1', MESSAGING_WEBHOOK_SECRET: WEBHOOK_SECRET });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { CallEventSource } = await import('../../src/common/contracts/call-events.js');
    const { MessagingProviders, StaticMessagingProviders } = await import('../../src/modules/messaging/messaging-providers.js');
    const { InMemoryMessagingProvider } = await import('../../src/modules/messaging/in-memory-provider.js');
    const { MessageDispatcher } = await import('../../src/modules/messaging/message-dispatcher.js');

    smsDouble = new InMemoryMessagingProvider('SMS');
    waDouble = new InMemoryMessagingProvider('WHATSAPP');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CallEventSource)
      .useValue({ events$: new Subject<CallEvent>().asObservable(), liveLegs$: new Subject() })
      .overrideProvider(MessagingProviders)
      .useValue(new StaticMessagingProviders({ SMS: smsDouble, WHATSAPP: waDouble }))
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
    dispatcher = app.get(MessageDispatcher);
  }, 60_000);

  afterAll(async () => {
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
    A = fx.A;
    B = fx.B;
    smsDouble.reset();
    waDouble.reset();
    await asOwner(owner, A.id, (c) =>
      c.query(`INSERT INTO did_numbers (tenant_id, tenant_slug, number, enabled, updated_at) VALUES ($1, $2, $3, true, now())`, [
        A.id,
        A.slug,
        DID_A,
      ]),
    );
  });

  async function login(email: string): Promise<string> {
    const r = await request(app.getHttpServer())
      .post('/auth/login')
      .set({ ...CSRF, 'x-forwarded-for': `198.51.100.${(ipSeq++ % 200) + 1}` })
      .send({ email, password: fx.password });
    expect(r.status, r.text).toBe(200);
    return (r.body as { accessToken: string }).accessToken;
  }

  const call = (method: 'get' | 'post' | 'patch', path: string, token: string | null, body?: object) => {
    const r = request(app.getHttpServer())[method](path);
    if (token) r.set('Authorization', `Bearer ${token}`);
    return body ? r.send(body) : r;
  };

  async function seed(o: SeedConv): Promise<string> {
    const tenant = o.tenant ?? A;
    const id = randomUUID();
    const inbound =
      o.lastInboundHoursAgo === null || o.lastInboundHoursAgo === undefined ? null : new Date(Date.now() - o.lastInboundHoursAgo * HOUR);
    await asOwner(owner, tenant.id, (c) =>
      c.query(
        `INSERT INTO conversations (id, tenant_id, channel, contact_number, business_number, assigned_user_id, last_inbound_at, updated_at)
         VALUES ($1, $2, $3::"MessagingChannel", $4, $5, $6, $7, now())`,
        [id, tenant.id, o.channel ?? 'WHATSAPP', o.contact, DID_A, o.assigned ?? null, inbound],
      ),
    );
    return id;
  }

  async function seedMessage(
    tenantId: string,
    conversationId: string,
    direction: 'INBOUND' | 'OUTBOUND',
    body: string,
    status: string,
    createdAt: Date,
  ) {
    await asOwner(owner, tenantId, (c) =>
      c.query(
        `INSERT INTO messages (id, tenant_id, conversation_id, channel, direction, status, body, created_at, updated_at)
         VALUES ($1, $2, $3, 'WHATSAPP', $4::"MessageDirection", $5::"MessageStatus", $6, $7, $7)`,
        [randomUUID(), tenantId, conversationId, direction, status, body, createdAt],
      ),
    );
  }

  async function messageRows(
    tenantId: string,
    conversationId: string,
  ): Promise<Array<{ status: string; body: string; provider_message_id: string | null; failure_code: string | null }>> {
    const { rows } = await asOwner(owner, tenantId, (c) =>
      c.query(
        `SELECT status::text AS status, body, provider_message_id, failure_code FROM messages WHERE conversation_id = $1 ORDER BY created_at`,
        [conversationId],
      ),
    );
    return rows;
  }

  describe('visibility and authentication', () => {
    it('refuses a request without a bearer token (401)', async () => {
      const res = await call('get', '/inbox/conversations', null);
      expect(res.status).toBe(401);
    });

    it('an agent sees unassigned conversations and their own, never another agent conversation or another tenant', async () => {
      const unassigned = await seed({ contact: '+15550101', lastInboundHoursAgo: 1 });
      const mine = await seed({ contact: '+15550102', assigned: A.agent1.id, lastInboundHoursAgo: 1 });
      const theirs = await seed({ contact: '+15550103', assigned: A.agent2.id, lastInboundHoursAgo: 1, channel: 'SMS' });
      const tenantB = await seed({ contact: '+15550104', tenant: B, lastInboundHoursAgo: 1 });

      const res = await call('get', '/inbox/conversations', await login(A.agent1.email)).expect(200);
      const ids = (res.body as ConversationRecord[]).map((c) => c.id).sort();
      expect(ids).toEqual([unassigned, mine].sort());
      expect(ids).not.toContain(theirs);
      expect(ids).not.toContain(tenantB);
    });

    it('a supervisor sees every conversation of its own tenant and none of another tenant', async () => {
      const c1 = await seed({ contact: '+15550101', lastInboundHoursAgo: 1 });
      const c2 = await seed({ contact: '+15550102', assigned: A.agent2.id, lastInboundHoursAgo: 1, channel: 'SMS' });
      const other = await seed({ contact: '+15550104', tenant: B, lastInboundHoursAgo: 1 });

      const res = await call('get', '/inbox/conversations', await login(A.supervisor.email)).expect(200);
      const ids = (res.body as ConversationRecord[]).map((c) => c.id).sort();
      expect(ids).toEqual([c1, c2].sort());
      expect(ids).not.toContain(other);
    });

    it('reports canSendFreeText: SMS is always true; WhatsApp is true inside 24 hours and false after', async () => {
      const inside = await seed({ contact: '+15550101', lastInboundHoursAgo: 2 });
      const outside = await seed({ contact: '+15550102', lastInboundHoursAgo: 25 });
      const sms = await seed({ contact: '+15550103', channel: 'SMS', lastInboundHoursAgo: null });
      const res = (await call('get', '/inbox/conversations', await login(A.supervisor.email)).expect(200)).body as ConversationRecord[];
      const byId = Object.fromEntries(res.map((c) => [c.id, c]));
      expect(byId[inside]!.canSendFreeText).toBe(true);
      expect(byId[outside]!.canSendFreeText).toBe(false);
      expect(byId[sms]!.canSendFreeText).toBe(true);
    });

    it('an agent cannot read the thread of a conversation assigned to someone else (404, not 403)', async () => {
      const theirs = await seed({ contact: '+15550103', assigned: A.agent2.id, channel: 'SMS', lastInboundHoursAgo: 1 });
      const res = await call('get', `/inbox/conversations/${theirs}/messages`, await login(A.agent1.email));
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
    });

    it('another tenant cannot read, send to or change a conversation (404 for every route)', async () => {
      const convA = await seed({ contact: '+15550101', lastInboundHoursAgo: 1 });
      const tokenB = await login(B.supervisor.email);
      expect((await call('get', `/inbox/conversations/${convA}/messages`, tokenB)).status).toBe(404);
      expect((await call('post', `/inbox/conversations/${convA}/messages`, tokenB, { text: 'hi' })).status).toBe(404);
      expect((await call('patch', `/inbox/conversations/${convA}`, tokenB, { status: 'CLOSED' })).status).toBe(404);
    });

    it('a malformed conversation id is a 404, not a database error', async () => {
      const token = await login(A.supervisor.email);
      expect((await call('get', '/inbox/conversations/not-a-uuid/messages', token)).status).toBe(404);
      expect((await call('patch', '/inbox/conversations/not-a-uuid', token, { status: 'CLOSED' })).status).toBe(404);
    });

    it('the thread lists messages oldest first, inbound and outbound together', async () => {
      const conv = await seed({ contact: '+15550101', lastInboundHoursAgo: 1 });
      const t0 = Date.now() - 60_000;
      await seedMessage(A.id, conv, 'OUTBOUND', 'second', 'SENT', new Date(t0 + 1000));
      await seedMessage(A.id, conv, 'INBOUND', 'first', 'RECEIVED', new Date(t0));
      const res = await call('get', `/inbox/conversations/${conv}/messages`, await login(A.supervisor.email)).expect(200);
      expect((res.body as MessageRecord[]).map((m) => [m.direction, m.body])).toEqual([
        ['INBOUND', 'first'],
        ['OUTBOUND', 'second'],
      ]);
    });
  });

  describe('sending', () => {
    it('an assignee sends free text on WhatsApp inside the window: 202 QUEUED, then SENT with the provider id', async () => {
      const conv = await seed({ contact: '+15550101', assigned: A.agent1.id, lastInboundHoursAgo: 1 });
      const token = await login(A.agent1.email);
      const res = await call('post', `/inbox/conversations/${conv}/messages`, token, { text: 'We will call you at nine.' });
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ direction: 'OUTBOUND', status: 'QUEUED', body: 'We will call you at nine.', conversationId: conv });

      await dispatcher.idle();
      expect(waDouble.sent).toHaveLength(1);
      expect(waDouble.sent[0]).toMatchObject({ channel: 'WHATSAPP', from: DID_A, to: '+15550101', body: 'We will call you at nine.' });
      const rows = await messageRows(A.id, conv);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'SENT', body: 'We will call you at nine.' });
      expect(rows[0]!.provider_message_id).toMatch(/^mem-/);
    });

    it('free text on WhatsApp outside the 24-hour window is refused (409 outside_service_window) and never reaches the provider', async () => {
      const conv = await seed({ contact: '+15550101', assigned: A.agent1.id, lastInboundHoursAgo: 25 });
      const res = await call('post', `/inbox/conversations/${conv}/messages`, await login(A.agent1.email), {
        text: 'Are you still there?',
      });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'outside_service_window' });
      await dispatcher.idle();
      expect(waDouble.sent).toHaveLength(0);
      expect(await messageRows(A.id, conv)).toHaveLength(0);
    });

    it('a template outside the window is sent: the provider gets the template id, language, variables and rendered body', async () => {
      const conv = await seed({ contact: '+15550101', assigned: A.agent1.id, lastInboundHoursAgo: 40 });
      const res = await call('post', `/inbox/conversations/${conv}/messages`, await login(A.agent1.email), {
        templateId: 'appointment_reminder',
        variables: ['Ana', 'Monday 9:00'],
      });
      expect(res.status).toBe(202);
      await dispatcher.idle();
      expect(waDouble.sent).toHaveLength(1);
      expect(waDouble.sent[0]!.template).toEqual({ id: 'appointment_reminder', language: 'en_US', params: ['Ana', 'Monday 9:00'] });
      expect(waDouble.sent[0]!.body).toBe('Hello Ana, this is a reminder of your appointment on Monday 9:00.');
      expect((await messageRows(A.id, conv))[0]).toMatchObject({ status: 'SENT' });
    });

    it('a template not on the closed list is refused (400 unknown_template); a wrong variable count too (400 template_params)', async () => {
      const conv = await seed({ contact: '+15550101', assigned: A.agent1.id, lastInboundHoursAgo: 40 });
      const token = await login(A.agent1.email);
      const unknown = await call('post', `/inbox/conversations/${conv}/messages`, token, { templateId: 'winter_promo', variables: ['x'] });
      expect(unknown.status).toBe(400);
      expect(unknown.body).toEqual({ error: 'unknown_template' });
      const count = await call('post', `/inbox/conversations/${conv}/messages`, token, {
        templateId: 'appointment_reminder',
        variables: ['Ana'],
      });
      expect(count.status).toBe(400);
      expect(count.body).toEqual({ error: 'template_params' });
      expect(await messageRows(A.id, conv)).toHaveLength(0);
    });

    it('a template on an SMS conversation is refused (400 template_not_allowed)', async () => {
      const conv = await seed({ contact: '+15550101', channel: 'SMS', lastInboundHoursAgo: null });
      const res = await call('post', `/inbox/conversations/${conv}/messages`, await login(A.supervisor.email), {
        templateId: 'callback_request',
        variables: ['Ana'],
      });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'template_not_allowed' });
    });

    it('free text on SMS needs no window: sent even though the customer never wrote', async () => {
      const conv = await seed({ contact: '+15550101', channel: 'SMS', lastInboundHoursAgo: null });
      const res = await call('post', `/inbox/conversations/${conv}/messages`, await login(A.supervisor.email), {
        text: 'Your order shipped.',
      });
      expect(res.status).toBe(202);
      await dispatcher.idle();
      expect(smsDouble.sent).toHaveLength(1);
      expect((await messageRows(A.id, conv))[0]).toMatchObject({ status: 'SENT' });
    });

    it('a provider rejection marks the message FAILED with a short code, not the provider text', async () => {
      const conv = await seed({ contact: '+15550101', assigned: A.agent1.id, lastInboundHoursAgo: 1 });
      waDouble.failNext('provider_rejected');
      const res = await call('post', `/inbox/conversations/${conv}/messages`, await login(A.agent1.email), { text: 'hello' });
      expect(res.status).toBe(202);
      await dispatcher.idle();
      expect((await messageRows(A.id, conv))[0]).toMatchObject({ status: 'FAILED', failure_code: 'provider_rejected' });
    });

    it('a body over 1600 characters, or an empty body, is refused (400) and nothing is queued', async () => {
      const conv = await seed({ contact: '+15550101', channel: 'SMS', lastInboundHoursAgo: null });
      const token = await login(A.supervisor.email);
      expect((await call('post', `/inbox/conversations/${conv}/messages`, token, { text: 'a'.repeat(1601) })).status).toBe(400);
      expect((await call('post', `/inbox/conversations/${conv}/messages`, token, { text: '' })).status).toBe(400);
      expect(await messageRows(A.id, conv)).toHaveLength(0);
    });

    it('an agent cannot send on an unassigned conversation (403), nor on one assigned to someone else (404)', async () => {
      const unassigned = await seed({ contact: '+15550101', channel: 'SMS', lastInboundHoursAgo: null });
      const theirs = await seed({ contact: '+15550102', channel: 'SMS', assigned: A.agent2.id, lastInboundHoursAgo: null });
      const token = await login(A.agent1.email);
      expect((await call('post', `/inbox/conversations/${unassigned}/messages`, token, { text: 'hi' })).status).toBe(403);
      expect((await call('post', `/inbox/conversations/${theirs}/messages`, token, { text: 'hi' })).status).toBe(404);
    });

    it('a closed conversation refuses sends (409 conversation_closed)', async () => {
      const conv = await seed({ contact: '+15550101', channel: 'SMS', lastInboundHoursAgo: null });
      const token = await login(A.supervisor.email);
      expect((await call('patch', `/inbox/conversations/${conv}`, token, { status: 'CLOSED' })).status).toBe(200);
      const res = await call('post', `/inbox/conversations/${conv}/messages`, token, { text: 'hi' });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'conversation_closed' });
    });
  });

  describe('assignment and closing', () => {
    it('an agent claims an unassigned conversation (200), cannot hand it to another agent (403), and cannot release one it does not hold (403)', async () => {
      const conv = await seed({ contact: '+15550101', channel: 'SMS', lastInboundHoursAgo: null });
      const token = await login(A.agent1.email);
      const claim = await call('patch', `/inbox/conversations/${conv}`, token, { assignedUserId: A.agent1.id });
      expect(claim.status).toBe(200);
      expect(claim.body).toMatchObject({ id: conv, assignedUserId: A.agent1.id });

      expect((await call('patch', `/inbox/conversations/${conv}`, token, { assignedUserId: A.agent2.id })).status).toBe(403);
      expect((await call('patch', `/inbox/conversations/${conv}`, token, { assignedUserId: null })).status).toBe(200);
      const unassigned = await seed({ contact: '+15550102', channel: 'SMS', lastInboundHoursAgo: null });
      expect((await call('patch', `/inbox/conversations/${unassigned}`, token, { assignedUserId: null })).status).toBe(403);
    });

    it('a supervisor assigns to an agent of the same tenant (200), but a user of another tenant is refused (400)', async () => {
      const conv = await seed({ contact: '+15550101', channel: 'SMS', lastInboundHoursAgo: null });
      const token = await login(A.supervisor.email);
      const ok = await call('patch', `/inbox/conversations/${conv}`, token, { assignedUserId: A.agent2.id });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ assignedUserId: A.agent2.id });
      const foreign = await call('patch', `/inbox/conversations/${conv}`, token, { assignedUserId: B.agent1.id });
      expect(foreign.status).toBe(400);
      expect(foreign.body).toEqual({ error: 'bad_request' });
    });

    it('an empty patch is refused (400)', async () => {
      const conv = await seed({ contact: '+15550101', channel: 'SMS', lastInboundHoursAgo: null });
      expect((await call('patch', `/inbox/conversations/${conv}`, await login(A.supervisor.email), {})).status).toBe(400);
    });

    it('an inbound message reopens a closed conversation', async () => {
      const conv = await seed({ contact: '+15550101', channel: 'SMS', lastInboundHoursAgo: null });
      const token = await login(A.supervisor.email);
      await call('patch', `/inbox/conversations/${conv}`, token, { status: 'CLOSED' }).expect(200);

      const body = {
        eventId: `evt-${randomUUID()}`,
        channel: 'sms',
        type: 'inbound',
        businessNumber: DID_A,
        contactNumber: '+15550101',
        providerMessageId: `pm-${randomUUID()}`,
        text: 'Me again',
      };
      const ts = String(Math.floor(Date.now() / 1000));
      const hook = await request(app.getHttpServer())
        .post('/inbox/webhooks/sms')
        .set({ 'x-azid-timestamp': ts, 'x-azid-signature': signWebhook({ secret: WEBHOOK_SECRET, timestamp: ts, body }) })
        .send(body)
        .expect(200);
      expect(hook.body).toEqual({ status: 'accepted' });

      const after = (await call('get', '/inbox/conversations', token).expect(200)).body as ConversationRecord[];
      expect(after.find((c) => c.id === conv)).toMatchObject({ status: 'OPEN' });
    });
  });
});
