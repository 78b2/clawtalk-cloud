import { Global, Inject, Logger, Module, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import { RateLimiter, SipRevoker } from '../common/contracts/index.js';
import type { Env } from '../config/env.schema.js';
import { REDIS_CLIENT } from './redis.constants.js';
import { RedisRateLimiter } from './redis-rate-limiter.js';
import { RevocationService } from './revocation.service.js';

/** Fail fast (D2, D12): a Redis outage surfaces as 503 within seconds, never as a hung request. */
const CONNECT_TIMEOUT_MS = 1_500;
const COMMAND_TIMEOUT_MS = 2_000;

function createRedisClient(url: string): Redis {
  const logger = new Logger('Redis');
  const client = new Redis(url, {
    lazyConnect: true,
    enableReadyCheck: false,
    connectTimeout: CONNECT_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
  });
  client.on('error', (err: Error) => logger.warn(`Redis connection error (${err.name})`));
  return client;
}

/** Global Redis module exposing `SipRevoker`, `RateLimiter`, `RevocationService`, and `RedisRateLimiter`. */
@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => createRedisClient(config.get('REDIS_URL', { infer: true })),
    },
    {
      provide: RevocationService,
      inject: [REDIS_CLIENT, ConfigService],
      useFactory: (redis: Redis, config: ConfigService<Env, true>) =>
        new RevocationService(redis, config.get('SIP_CREDENTIAL_TTL_SECONDS', { infer: true })),
    },
    {
      provide: SipRevoker,
      useExisting: RevocationService,
    },
    {
      provide: RedisRateLimiter,
      inject: [REDIS_CLIENT],
      useFactory: (redis: Redis) => new RedisRateLimiter(redis),
    },
    {
      provide: RateLimiter,
      useExisting: RedisRateLimiter,
    },
  ],
  exports: [REDIS_CLIENT, RevocationService, SipRevoker, RedisRateLimiter, RateLimiter],
})
export class RedisModule implements OnModuleDestroy {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  onModuleDestroy(): void {
    this.redis.disconnect();
  }
}
