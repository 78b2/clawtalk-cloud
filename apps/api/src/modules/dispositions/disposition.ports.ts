import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { TenantId } from '../../database/tenant-id.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { REDIS_CLIENT } from '../../redis/redis.constants.js';
import { DialerQueue } from '../dialer/dialer-queue.js';

/**
 * Task 8.7: puts a callback back into the campaign's dialer queue at the agent's time.
 * Default: the dialer's own `DialerQueue.schedule`, so the key and the score (milliseconds) are defined once, in the dialer.
 */
export interface CallbackScheduler {
  schedule(input: { tenantId: TenantId; campaignId: string; contactId: string; atMs: number }): Promise<void>;
}

export const CALLBACK_SCHEDULER = Symbol('CALLBACK_SCHEDULER');

/**
 * The campaigns DNC list (task 8.6 DNC, task 8.9). Written by the campaigns module, inside the disposition's own
 * transaction, so a DNC disposition and its DNC entry commit together or not at all.
 */
export interface CampaignDncPort {
  addToDnc(tx: Prisma.TransactionClient, scope: { tenantId: TenantId; campaignId: string; contactId: string }): Promise<void>;
}

export const CAMPAIGN_DNC_PORT = Symbol('CAMPAIGN_DNC_PORT');

@Injectable()
export class RedisCallbackScheduler implements CallbackScheduler {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async schedule(input: { tenantId: TenantId; campaignId: string; contactId: string; atMs: number }): Promise<void> {
    await new DialerQueue(this.redis).schedule(input.tenantId, input.campaignId, input.contactId, input.atMs);
  }
}

/**
 * Until the campaigns module provides the real DNC list, a DNC disposition is refused (503) instead of being
 * recorded without the list entry. Fail closed: a DNC that is not honoured is a compliance failure.
 */
@Injectable()
export class UnwiredCampaignDncPort implements CampaignDncPort {
  addToDnc(): Promise<void> {
    return Promise.reject(new Error('campaign DNC list is not wired'));
  }
}
