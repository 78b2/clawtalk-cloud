import { Logger, Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module.js';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../../redis/redis.constants.js';
import { ConfirmationTokens, RedisOrderTokenStore, type OrderTokenStore } from './confirmation-tokens.js';
import { INTENDED_NUMBER_PROVIDER, createNumberProvider } from './number-provider.factory.js';
import { NUMBER_PROVIDER, ORDER_TOKEN_STORE } from './numbers.constants.js';
import { NumberReleaseController, NumbersInventoryController } from './numbers-inventory.controller.js';
import { NumbersInventoryService } from './numbers-inventory.service.js';

/**
 * Sprint 9 number provisioning. The carrier is chosen by `createNumberProvider` (Telnyx by `NUMBER_PROVIDER=telnyx` with
 * its key, otherwise the test double in development or test, otherwise a provider that refuses every call). Boot logs
 * the mode and, when a provider is refused, the names of the missing variables. It never logs a value.
 */
@Module({
  imports: [BillingModule],
  controllers: [NumbersInventoryController, NumberReleaseController],
  providers: [
    {
      provide: NUMBER_PROVIDER,
      useFactory: () => {
        const { provider, mode, missing } = createNumberProvider(process.env);
        const logger = new Logger('NumbersModule');
        if (mode === 'telnyx' || mode === 'vonage') {
          logger.log(`Number provider: ${mode}`);
        } else if (mode === 'memory') {
          logger.warn('Number provider: memory (in-memory test double, development and test only)');
        } else {
          logger.error(
            `Number provider unconfigured: set ${missing.join(', ')} (names only). Every number search and purchase is refused until then. The intended carrier is ${INTENDED_NUMBER_PROVIDER}.`,
          );
        }
        return provider;
      },
    },
    {
      provide: ORDER_TOKEN_STORE,
      inject: [REDIS_CLIENT],
      useFactory: (redis: Redis): OrderTokenStore => new RedisOrderTokenStore(redis),
    },
    {
      provide: ConfirmationTokens,
      inject: [ORDER_TOKEN_STORE],
      useFactory: (store: OrderTokenStore) => new ConfirmationTokens(store),
    },
    NumbersInventoryService,
  ],
  exports: [NumbersInventoryService],
})
export class NumbersModule {}
