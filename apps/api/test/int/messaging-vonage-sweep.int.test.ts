// Sprint 12: the restart sweep re-dispatches QUEUED outbound rows older than the bound, across tenants, under RLS. It is
// idempotent (a claim moves updated_at, so a second pass skips the row), skips a row this process is still sending, and
// leaves suspended tenants alone. The provider is a fake: no test reaches Vonage.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { ProviderSendRequest, ProviderSendResult } from '../../src/modules/messaging/messaging.provider.js';
import { MessageDispatcher } from '../../src/modules/messaging/message-dispatcher.js';
import { MessagingProviders, StaticMessagingProviders } from '../../src/modules/messaging/messaging-providers.js';
import { QUEUED_RECOVERY_AFTER_MS, QueuedMessageRecovery, QueuedRecoveryBoot } from '../../src/modules/messaging/queued-recovery.js';
import { parseTenantId } from '../../src/database/tenant-id.js';
import { type AuthFixtures, type AuthTenantFixture, seedAuthFixtures } from '../helpers/auth-fixtures.js';
import { asOwner, ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { REDIS_URL, applyApiTestEnv, describeRedis } from '../helpers/env.js';
import { clearFixtureRedisKeys } from '../helpers/redis-keys.js';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

const MINUTE = 60_000;

/** Fake provider: records every send and answers with a fresh id. `gate` holds a send until released. */
class FakeProvider {
  readonly sends: ProviderSendRequest[] = [];
  gate: Promise<void> | null = null;
  private n = 0;
  async send(request: ProviderSendRequest): Promise<ProviderSendResult> {
    if (this.gate) await this.gate;
    this.sends.push(request);
    this.n += 1;
    return { providerMessageId: `pm-fake-${this.n}` };
  }
}

describeRedis('Sprint 12 QUEUED restart sweep', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;
  let fx: AuthFixtures;
  let tenantA: AuthTenantFixture;
  let tenantB: AuthTenantFixture;
  const sms = new FakeProvider();
  const whatsapp = new FakeProvider();

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await clearFixtureRedisKeys(redis);
    applyApiTestEnv({ REDIS_URL, TRUST_PROXY_HOPS: '1', MESSAGING_WEBHOOK_SECRET: 'test-only-messaging-webhook-secret-0123456789abcdef' });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { CallEventSource } = await import('../../src/common/contracts/call-events.js');
    const { Subject } = await import('rxjs');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CallEventSource)
      .useValue({ events$: new Subject().asObservable(), liveLegs$: new Subject() })
      .overrideProvider(MessagingProviders)
      .useValue(new StaticMessagingProviders({ SMS: sms, WHATSAPP: whatsapp }))
      // The boot pass is switched off here: each test runs the sweep itself, so nothing races the seeded rows.
      .overrideProvider(QueuedRecoveryBoot)
      .useValue({})
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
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
    tenantA = fx.A;
    tenantB = fx.B;
    sms.sends.length = 0;
    sms.gate = null;
    whatsapp.sends.length = 0;
    whatsapp.gate = null;
  });

  /** A conversation plus one outbound message whose `updated_at` is `ageMinutes` old. */
  async function seed(
    tenant: AuthTenantFixture,
    o: {
      channel: 'SMS' | 'WHATSAPP';
      status: 'QUEUED' | 'SENT';
      ageMinutes: number;
      business: string;
      contact: string;
      body?: string;
      templateId?: string;
      params?: string[];
    },
  ): Promise<{ conversationId: string; messageId: string }> {
    const conversationId = randomUUID();
    const messageId = randomUUID();
    const at = new Date(Date.now() - o.ageMinutes * MINUTE);
    await asOwner(owner, tenant.id, async (c) => {
      await c.query(
        `INSERT INTO conversations (id, tenant_id, channel, contact_number, business_number, last_inbound_at, created_at, updated_at)
         VALUES ($1, $2, $3::"MessagingChannel", $4, $5, now(), $6, $6)`,
        [conversationId, tenant.id, o.channel, o.contact, o.business, at],
      );
      await c.query(
        `INSERT INTO messages (id, tenant_id, conversation_id, channel, direction, status, body, template_id, template_params, created_at, updated_at)
         VALUES ($1, $2, $3, $4::"MessagingChannel", 'OUTBOUND', $5::"MessageStatus", $6, $7, $8, $9, $9)`,
        [messageId, tenant.id, conversationId, o.channel, o.status, o.body ?? 'stale body', o.templateId ?? null, o.params ?? [], at],
      );
    });
    return { conversationId, messageId };
  }

  async function statusOf(tenant: AuthTenantFixture, id: string): Promise<{ status: string; provider_message_id: string | null }> {
    const { rows } = await asOwner(owner, tenant.id, (c) =>
      c.query<{ status: string; provider_message_id: string | null }>(
        `SELECT status::text AS status, provider_message_id FROM messages WHERE id = $1`,
        [id],
      ),
    );
    return rows[0]!;
  }

  async function sweepNow() {
    const result = await app.get(QueuedMessageRecovery).sweep(new Date());
    await app.get(MessageDispatcher).idle();
    return result;
  }

  it('the bound is two minutes, so a row queued seconds ago is not swept', () => {
    expect(QUEUED_RECOVERY_AFTER_MS).toBe(2 * MINUTE);
  });

  it('re-dispatches a stale QUEUED SMS once: SENT with the provider id, from and to as stored', async () => {
    const { messageId } = await seed(tenantA, {
      channel: 'SMS',
      status: 'QUEUED',
      ageMinutes: 10,
      business: '+15550100',
      contact: '+15550199',
    });
    const result = await sweepNow();
    expect(result.claimed).toBe(1);
    expect(sms.sends).toHaveLength(1);
    expect(sms.sends[0]).toMatchObject({ channel: 'SMS', from: '+15550100', to: '+15550199', body: 'stale body', clientRef: messageId });
    expect(await statusOf(tenantA, messageId)).toEqual({ status: 'SENT', provider_message_id: 'pm-fake-1' });
  });

  it('a second pass does not send the row again (idempotent)', async () => {
    const { messageId } = await seed(tenantA, {
      channel: 'SMS',
      status: 'QUEUED',
      ageMinutes: 10,
      business: '+15550100',
      contact: '+15550199',
    });
    await sweepNow();
    const again = await sweepNow();
    expect(again.claimed).toBe(0);
    expect(sms.sends).toHaveLength(1);
    expect((await statusOf(tenantA, messageId)).status).toBe('SENT');
  });

  it('leaves a fresh QUEUED row alone: it may still be in flight', async () => {
    const { messageId } = await seed(tenantA, {
      channel: 'SMS',
      status: 'QUEUED',
      ageMinutes: 0,
      business: '+15550100',
      contact: '+15550199',
    });
    const result = await sweepNow();
    expect(result.claimed).toBe(0);
    expect(sms.sends).toHaveLength(0);
    expect((await statusOf(tenantA, messageId)).status).toBe('QUEUED');
  });

  it('never touches a stale row that is already SENT', async () => {
    const { messageId } = await seed(tenantA, {
      channel: 'SMS',
      status: 'SENT',
      ageMinutes: 60,
      business: '+15550100',
      contact: '+15550199',
    });
    await sweepNow();
    expect(sms.sends).toHaveLength(0);
    expect((await statusOf(tenantA, messageId)).status).toBe('SENT');
  });

  it('sweeps every tenant, and re-sends a WhatsApp template with its name, language and parameters', async () => {
    const { messageId } = await seed(tenantB, {
      channel: 'WHATSAPP',
      status: 'QUEUED',
      ageMinutes: 30,
      business: '+15550200',
      contact: '+15550300',
      templateId: 'callback_request',
      params: ['Ann'],
    });
    const result = await sweepNow();
    expect(result.claimed).toBe(1);
    expect(whatsapp.sends).toHaveLength(1);
    expect(whatsapp.sends[0]).toMatchObject({
      channel: 'WHATSAPP',
      from: '+15550200',
      to: '+15550300',
      template: { id: 'callback_request', language: 'en_US', params: ['Ann'] },
      clientRef: messageId,
    });
    expect((await statusOf(tenantB, messageId)).status).toBe('SENT');
  });

  it('does not send a row this process is still dispatching, even when it is older than the bound', async () => {
    const { messageId } = await seed(tenantA, {
      channel: 'SMS',
      status: 'QUEUED',
      ageMinutes: 10,
      business: '+15550100',
      contact: '+15550199',
    });
    let release!: () => void;
    sms.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    app.get(MessageDispatcher).enqueue({
      tenantId: parseTenantId(tenantA.id),
      messageId,
      conversationId: (await asOwner(owner, tenantA.id, (c) => c.query<{ id: string }>(`SELECT id FROM conversations LIMIT 1`))).rows[0]!
        .id,
      assignedUserId: null,
      request: { channel: 'SMS', from: '+15550100', to: '+15550199', body: 'stale body', clientRef: messageId },
    });
    const during = await app.get(QueuedMessageRecovery).sweep(new Date());
    expect(during.claimed).toBe(0);
    release();
    await app.get(MessageDispatcher).idle();
    expect(sms.sends).toHaveLength(1);
    expect((await statusOf(tenantA, messageId)).status).toBe('SENT');
  });

  it('leaves the rows of a suspended tenant QUEUED and sends nothing for it', async () => {
    const { messageId } = await seed(tenantB, {
      channel: 'SMS',
      status: 'QUEUED',
      ageMinutes: 10,
      business: '+15550200',
      contact: '+15550300',
    });
    await asOwner(owner, tenantB.id, (c) => c.query(`UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1`, [tenantB.id]));
    const result = await sweepNow();
    expect(result.claimed).toBe(0);
    expect(sms.sends).toHaveLength(0);
    expect((await statusOf(tenantB, messageId)).status).toBe('QUEUED');
  });
});
