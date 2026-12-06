// Sprint 12 (Telnyx): the outbound path through the real MessageDispatcher and TelnyxMessagingAdapter. The provider registry
// is built from a Telnyx configuration with a stubbed fetch, and global fetch is guarded to fail, so nothing reaches Telnyx.
// Checked: the endpoint, Bearer auth, the Idempotency-Key, the body shapes, the recorded provider id, and the failure codes.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { type AuthFixtures, type AuthTenantFixture, seedAuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };
const TELNYX_KEY = 'KEY-SENTINEL-telnyx-send-int-only';
const PROFILE = '40019f2a-0000-4000-8000-000000000001';
const DID_A = '+15550100';
const CUSTOMER = '+15550199';
const TELNYX_PUBLIC_KEY = Buffer.alloc(32, 9).toString('base64');

interface Call {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describeRedis('Sprint 12 Telnyx send path', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let A: AuthTenantFixture;
  let ipSeq = 1;
  let calls: Call[] = [];
  /** Answers for the next provider calls, in order. An empty queue means a 200 with a fresh id. */
  let answers: Array<() => Response> = [];
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    for (const key of ['MESSAGING_PROVIDER', 'TELNYX_API_KEY', 'TELNYX_MESSAGING_PROFILE_ID', 'TELNYX_PUBLIC_KEY'])
      savedEnv[key] = process.env[key];
    const telnyxEnv = {
      MESSAGING_PROVIDER: 'telnyx',
      TELNYX_API_KEY: TELNYX_KEY,
      TELNYX_MESSAGING_PROFILE_ID: PROFILE,
      TELNYX_PUBLIC_KEY,
    };
    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1', ...telnyxEnv });
    // Global fetch must never be reached. The Telnyx adapter gets the stub below, injected through the registry.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('network must not be reached in tests'))),
    );

    const stub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      const text = typeof init?.body === 'string' ? init.body : '{}';
      calls.push({ url: href, headers, body: JSON.parse(text) as Record<string, unknown> });
      const next = answers.shift();
      return next ? next() : json({ data: { id: `telnyx-${calls.length}`, record_type: 'message' } });
    }) as unknown as typeof fetch;

    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');
    const { CallEventSource } = await import('../../src/common/contracts/call-events.js');
    const { QueuedRecoveryBoot } = await import('../../src/modules/messaging/queued-recovery.js');
    const { MessagingProviders, createMessagingProviders } = await import('../../src/modules/messaging/messaging-providers.js');
    const { loadMessagingConfig } = await import('../../src/modules/messaging/messaging.config.js');
    const { Subject } = await import('rxjs');
    const registry = createMessagingProviders(loadMessagingConfig(telnyxEnv), stub);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CallEventSource)
      .useValue({ events$: new Subject().asObservable(), liveLegs$: new Subject() })
      .overrideProvider(QueuedRecoveryBoot)
      .useValue({})
      .overrideProvider(MessagingProviders)
      .useValue(registry)
      .compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    configureApp(app, env);
    await app.listen(0, '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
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
    calls = [];
    answers = [];
    await clearFixtureRedisKeys(redis);
    await resetDb(owner);
    fx = await seedAuthFixtures(owner);
    A = fx.A;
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

  /** A conversation on our DID. A WhatsApp one may have an inbound inside the 24-hour window, or none. */
  async function seedConversation(channel: 'SMS' | 'WHATSAPP', inboundNow: boolean): Promise<string> {
    const convId = randomUUID();
    await asOwner(owner, A.id, (c) =>
      c.query(
        `INSERT INTO conversations (id, tenant_id, channel, contact_number, business_number, last_inbound_at, updated_at)
         VALUES ($1, $2, '${channel}', $3, $4, ${inboundNow ? 'now()' : 'NULL'}, now())`,
        [convId, A.id, CUSTOMER, DID_A],
      ),
    );
    return convId;
  }

  /** Returns the supertest request itself, so callers can chain `.expect(...)` or await it. */
  function sendAs(token: string, convId: string, body: object) {
    return request(app.getHttpServer())
      .post(`/inbox/conversations/${convId}/messages`)
      .set({ ...CSRF, Authorization: `Bearer ${token}` })
      .send(body);
  }

  /** The dispatcher runs after the commit, so poll the row until it leaves QUEUED. */
  async function settled(id: string): Promise<{ status: string; provider_message_id: string | null; failure_code: string | null }> {
    for (let i = 0; i < 250; i++) {
      const { rows } = await asOwner(owner, A.id, (c) =>
        c.query<{ status: string; provider_message_id: string | null; failure_code: string | null }>(
          `SELECT status::text AS status, provider_message_id, failure_code FROM messages WHERE id = $1`,
          [id],
        ),
      );
      if (rows[0]!.status !== 'QUEUED') return rows[0]!;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`message ${id} never left QUEUED`);
  }

  it('sends an SMS to Telnyx /v2/messages with Bearer auth and records the Telnyx message id', async () => {
    const token = await login(A.supervisor.email);
    const conv = await seedConversation('SMS', false);
    const res = await sendAs(token, conv, { text: 'We will call you at nine.' }).expect(202);
    expect(res.body.status).toBe('QUEUED');
    const row = await settled(res.body.id as string);
    expect(row).toEqual({ status: 'SENT', provider_message_id: 'telnyx-1', failure_code: null });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.telnyx.com/v2/messages');
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${TELNYX_KEY}`);
    expect(calls[0]!.headers['Idempotency-Key']).toBe(res.body.id);
    expect(calls[0]!.body).toEqual({
      messaging_profile_id: PROFILE,
      from: DID_A,
      to: CUSTOMER,
      text: 'We will call you at nine.',
      type: 'SMS',
    });
  });

  it('sends WhatsApp free text inside the 24-hour window to /v2/messages/whatsapp as a text message', async () => {
    const token = await login(A.supervisor.email);
    const conv = await seedConversation('WHATSAPP', true);
    const res = await sendAs(token, conv, { text: 'Thanks for reaching out' }).expect(202);
    expect(await settled(res.body.id as string)).toMatchObject({ status: 'SENT', provider_message_id: 'telnyx-1' });
    expect(calls[0]!.url).toBe('https://api.telnyx.com/v2/messages/whatsapp');
    expect(calls[0]!.body).toEqual({
      from: DID_A,
      to: CUSTOMER,
      whatsapp_message: { type: 'text', text: { body: 'Thanks for reaching out', preview_url: false } },
    });
  });

  it('sends an approved WhatsApp template outside the window, with its parameters, to /v2/messages/whatsapp', async () => {
    const token = await login(A.supervisor.email);
    const conv = await seedConversation('WHATSAPP', false);
    const res = await sendAs(token, conv, { templateId: 'appointment_reminder', variables: ['Jane', 'Friday'] }).expect(202);
    expect(await settled(res.body.id as string)).toMatchObject({ status: 'SENT', provider_message_id: 'telnyx-1' });
    expect(calls[0]!.url).toBe('https://api.telnyx.com/v2/messages/whatsapp');
    expect(calls[0]!.body).toEqual({
      from: DID_A,
      to: CUSTOMER,
      whatsapp_message: {
        type: 'template',
        template: {
          name: 'appointment_reminder',
          language: { policy: 'deterministic', code: 'en_US' },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: 'Jane' },
                { type: 'text', text: 'Friday' },
              ],
            },
          ],
        },
      },
    });
  });

  it('refuses WhatsApp free text outside the window with 409 before any call to Telnyx', async () => {
    const token = await login(A.supervisor.email);
    const conv = await seedConversation('WHATSAPP', false);
    const res = await sendAs(token, conv, { text: 'hello' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'outside_service_window' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a template on SMS with 400 before any call to Telnyx', async () => {
    const token = await login(A.supervisor.email);
    const conv = await seedConversation('SMS', false);
    const res = await sendAs(token, conv, { templateId: 'appointment_reminder', variables: ['Jane', 'Friday'] });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'template_not_allowed' });
    expect(calls).toHaveLength(0);
  });

  it('a 429 from Telnyx leaves the message FAILED with provider_unavailable (retry is a later sweep, not this send)', async () => {
    const token = await login(A.supervisor.email);
    const conv = await seedConversation('SMS', false);
    answers.push(() => json({ errors: [] }, 429));
    const res = await sendAs(token, conv, { text: 'hello' }).expect(202);
    expect(await settled(res.body.id as string)).toEqual({
      status: 'FAILED',
      provider_message_id: null,
      failure_code: 'provider_unavailable',
    });
    expect(calls).toHaveLength(1);
  });

  it('a 422 from Telnyx leaves the message FAILED with a short http code and no provider text', async () => {
    const token = await login(A.supervisor.email);
    const conv = await seedConversation('SMS', false);
    answers.push(() => json({ errors: [{ detail: 'secret provider text' }] }, 422));
    const res = await sendAs(token, conv, { text: 'hello' }).expect(202);
    expect(await settled(res.body.id as string)).toEqual({ status: 'FAILED', provider_message_id: null, failure_code: 'http_422' });
  });

  it('a 200 with no message id is recorded as FAILED (no_message_id), never SENT', async () => {
    const token = await login(A.supervisor.email);
    const conv = await seedConversation('SMS', false);
    answers.push(() => json({ data: {} }));
    const res = await sendAs(token, conv, { text: 'hello' }).expect(202);
    expect(await settled(res.body.id as string)).toEqual({ status: 'FAILED', provider_message_id: null, failure_code: 'no_message_id' });
  });
});
