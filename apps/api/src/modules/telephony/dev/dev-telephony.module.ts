import { Module } from '@nestjs/common';
import { TelephonyModule } from '../telephony.module.js';
import { DevTelephonyController } from './dev-telephony.controller.js';

/**
 * Dev-only routes (spec 20 D6). AppModule imports this only when `isDevCredentialIssuerEnabled()` is true,
 * and the env schema rejects `DEV_CREDENTIALS_ENABLED=true` in production: two independent gates.
 */
@Module({
  imports: [TelephonyModule],
  controllers: [DevTelephonyController],
})
export class DevTelephonyModule {}

/** Evaluated when AppModule is loaded, so the env must be set before importing it. */
export function isDevCredentialIssuerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== 'production' && env.DEV_CREDENTIALS_ENABLED === 'true';
}
