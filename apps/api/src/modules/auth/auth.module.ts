import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { SessionLiveness } from '../../common/contracts/session-liveness.js';
import { OriginCsrfGuard } from '../../common/http/origin-csrf.guard.js';
import type { Env } from '../../config/env.schema.js';
import { AccessTokenVerifier } from './access-token.verifier.js';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { PasswordHasher } from './password-hasher.js';
import { PrismaSessionLiveness } from './session-liveness.service.js';

/**
 * Auth module (spec 21 §6, D7–D17): installs global `AuthGuard`, exposes login/refresh/logout/me,
 * and exports `AccessTokenVerifier` and `SessionLiveness` for TelephonyModule and RealtimeModule.
 */
@Module({
  imports: [
    JwtModule.registerAsync({
      global: true,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const issuer = config.get('JWT_ISSUER', { infer: true });
        const audience = config.get('JWT_AUDIENCE', { infer: true });
        return {
          secret: config.get('JWT_SECRET', { infer: true }),
          signOptions: { algorithm: 'HS256', expiresIn: '15m', issuer, audience },
          verifyOptions: { algorithms: ['HS256'], issuer, audience },
        };
      },
    }),
  ],
  controllers: [AuthController],
  providers: [
    PasswordHasher,
    AccessTokenVerifier,
    OriginCsrfGuard,
    PrismaSessionLiveness,
    { provide: SessionLiveness, useExisting: PrismaSessionLiveness },
    AuthService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  exports: [AccessTokenVerifier, SessionLiveness],
})
export class AuthModule {}
