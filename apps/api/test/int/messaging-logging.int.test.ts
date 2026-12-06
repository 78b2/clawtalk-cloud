// Sprint 10: message bodies are never logged. Every log line a messaging flow writes (Nest Logger methods and the raw
// stdout/stderr streams) is captured, and a unique body marker must not appear in any of them. Covers an inbound, a
// forged inbound, a free-text send, a provider failure and a delivery receipt. A probe line proves the capture works.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { ProviderWebhookEnvelope } from '@azidtalk/shared-types';
import { Redis } from 'ioredis';
import { Subject } from 'rxjs';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { CallEvent } from '../../src/common/contracts/call-events.js';
import type { InMemoryMessagingProvider } from '../../src/modules/messaging/in-memory-provider.js';
import type { MessageDispatcher } from '../../src/modules/messaging/message-dispatcher.js';
import { signWebhook } from '../../src/modules/messaging/webhook-signature.js';
import { type AuthFixtures, type AuthTenantFixture, seedAuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const WEBHOOK_SECRET = 'test-only-messaging-webhook-secret-0123456789abcdef';
const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };
const DID_A = '+15550100';
const CUSTOMER = '+15550199';
const MARKER = 'BODY-MARKER-never-log-me-7f3a91';

describeRedis('Sprint 10 messaging: message bodies never reach the logs', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let A: AuthTenantFixture;
  let smsDouble: InMemoryMessagingProvider;
  let waDouble: InMemoryMessagingProvider;
  let dispatcher: MessageDispatcher;
  let captured: string[] = [];
  let restores: Array<() => void> = [];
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
    const { InMemoryMessagingProvider: Double } = await import('../../src/modules/messaging/in-memory-provider.js');
    const { MessageDispatcher: Dispatcher } = await import('../../src/modules/messaging/message-dispatcher.js');
    smsDouble = new Double('SMS');
    waDouble = new Double('WHATSAPP');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CallEventSource)
      .useValue({ events$: new Subject<CallEvent>().asObservable(), liveLegs$: new Subject() })
      .overrideProvider(MessagingProviders)
      .useValue(new StaticMessagingProviders({ SMS: smsDouble, WHATSAPP: waDouble }))
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
    dispatcher = app.get(Dispatcher);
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
    smsDouble.reset();
    waDouble.reset();
    await asOwner(owner, A.id, (c) =>
      c.query(`INSERT INTO did_numbers (tenant_id, tenant_slug, number, enabled, updated_at) VALUES ($1, $2, $3, true, now())`, [
        A.id,
        A.slug,
        DID_A,
      ]),
    );
    captured = [];
    startCapture();
  });

  afterEach(() => {
    for (const restore of restores) restore();
    restores = [];
  });

  /** Captures Nest Logger calls (every level) and the raw stdout/stderr streams until `afterEach` restores them. */
  function startCapture(): void {
    const levels = ['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const;
    for (const level of levels) {
      const spy = vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        captured.push(args.map((a) => (typeof a === 'string' ? a : (JSON.stringify(a) ?? ''))).join(' '));
      });
      restores.push(() => spy.mockRestore());
    }
    for (const stream of [process.stdout, process.stderr]) {
      const original = stream.write.bind(stream) as (...a: unknown[]) => boolean;
      const spy = vi.spyOn(stream, 'write').mockImplementation((chunk: unknown, ...rest: unknown[]) => {
        captured.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
        return original(chunk, ...rest);
      });
      restores.push(() => spy.mockRestore());
    }
  }

  async function login(email: string): Promise<string> {
    const r = await request(app.getHttpServer())
      .post('/auth/login')
      .set({ ...CSRF, 'x-forwarded-for': `198.51.100.${(ipSeq++ % 200) + 1}` })
      .send({ email, password: fx.password });
    expect(r.status).toBe(200);
    return (r.body as { accessToken: string }).accessToken;
  }

  function signedHook(body: ProviderWebhookEnvelope, secret = WEBHOOK_SECRET) {
    const ts = String(Math.floor(Date.now() / 1000));
    return request(app.getHttpServer())
      .post('/inbox/webhooks/sms')
      .set({ 'x-azid-timestamp': ts, 'x-azid-signature': signWebhook({ secret, timestamp: ts, body }) })
      .send(body);
  }

  async function seedConversation(channel: 'SMS' | 'WHATSAPP', contact: string): Promise<string> {
    const id = randomUUID();
    await asOwner(owner, A.id, (c) =>
      c.query(
        `INSERT INTO conversations (id, tenant_id, channel, contact_number, business_number, assigned_user_id, last_inbound_at, updated_at)
         VALUES ($1, $2, $3::"MessagingChannel", $4, $5, $6, now(), now())`,
        [id, A.id, channel, contact, DID_A, A.agent1.id],
      ),
    );
    return id;
  }

  it('the capture works: a probe line written through the Nest Logger is seen', () => {
    new Logger('probe').log('probe-line-for-capture-check');
    expect(captured.some((line) => line.includes('probe-line-for-capture-check'))).toBe(true);
  });

  it('no captured line contains the body of an inbound, a forged inbound, a free-text send or a delivery receipt', async () => {
    const inbound: ProviderWebhookEnvelope = {
      eventId: `evt-${randomUUID()}`,
      channel: 'sms',
      type: 'inbound',
      businessNumber: DID_A,
      contactNumber: CUSTOMER,
      providerMessageId: `pm-${randomUUID()}`,
      text: `inbound ${MARKER}`,
    };
    expect((await signedHook(inbound)).status).toBe(200);

    // Forged: signed with another secret. The refusal must not echo the body.
    const forged = await signedHook(
      { ...inbound, eventId: `evt-${randomUUID()}`, text: `forged ${MARKER}` },
      'attacker-secret-attacker-secret-0000000',
    );
    expect(forged.status).toBe(401);

    const conv = (
      await asOwner(owner, A.id, (c) =>
        c.query<{ id: string }>(`SELECT id FROM conversations WHERE tenant_id = $1 AND contact_number = $2 AND channel = 'SMS'`, [
          A.id,
          CUSTOMER,
        ]),
      )
    ).rows[0]!.id;
    const send = await request(app.getHttpServer())
      .post(`/inbox/conversations/${conv}/messages`)
      .set('Authorization', `Bearer ${await login(A.supervisor.email)}`)
      .send({ text: `reply ${MARKER}` });
    expect(send.status).toBe(202);
    await dispatcher.idle();
    expect(smsDouble.sent).toHaveLength(1);

    const receipt: ProviderWebhookEnvelope = {
      eventId: `evt-${randomUUID()}`,
      channel: 'sms',
      type: 'status',
      businessNumber: DID_A,
      contactNumber: CUSTOMER,
      providerMessageId: smsDouble.providerIds[0]!,
      status: 'delivered',
    };
    expect((await signedHook(receipt)).status).toBe(200);

    expect(captured.filter((line) => line.includes(MARKER))).toEqual([]);
  });

  it('a provider rejection is logged with the message id and code only, never the body', async () => {
    const conv = await seedConversation('WHATSAPP', '+15550177');
    waDouble.failNext('provider_rejected');
    const send = await request(app.getHttpServer())
      .post(`/inbox/conversations/${conv}/messages`)
      .set('Authorization', `Bearer ${await login(A.agent1.email)}`)
      .send({ text: `failing ${MARKER}` });
    expect(send.status).toBe(202);
    await dispatcher.idle();
    const { rows } = await asOwner(owner, A.id, (c) =>
      c.query<{ status: string; failure_code: string }>(
        `SELECT status::text AS status, failure_code FROM messages WHERE conversation_id = $1`,
        [conv],
      ),
    );
    expect(rows[0]).toEqual({ status: 'FAILED', failure_code: 'provider_rejected' });
    expect(captured.filter((line) => line.includes(MARKER))).toEqual([]);
  });
});
