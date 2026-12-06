import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { AuthModule } from '../auth/auth.module.js';
import { CredentialIssuer } from './credential-issuer.service.js';
import { SipCredentialService } from './sip-credential.service.js';
import { TelephonyController } from './telephony.controller.js';

/** Ephemeral SIP and TURN credential issuance (spec 20, spec 21 D1–D5, §6). */
@Module({
  imports: [AuthModule],
  controllers: [TelephonyController],
  providers: [
    {
      provide: SipCredentialService,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        new SipCredentialService({
          kamailioAuthSecret: config.get('KAMAILIO_AUTH_SECRET', { infer: true }),
          turnAuthSecret: config.get('TURN_AUTH_SECRET', { infer: true }),
          ttlSeconds: config.get('SIP_CREDENTIAL_TTL_SECONDS', { infer: true }),
          turnTtlSeconds: config.get('TURN_CREDENTIAL_TTL_SECONDS', { infer: true }),
          sipDomain: config.get('SIP_DOMAIN', { infer: true }),
          wssUrl: config.get('SIP_WSS_URL', { infer: true }),
          turnUrls: config.get('TURN_URLS', { infer: true }),
        }),
    },
    CredentialIssuer,
  ],
  exports: [SipCredentialService, CredentialIssuer],
})
export class TelephonyModule {}
