import { Module } from '@nestjs/common';
import { PasswordHasher } from '../auth/password-hasher.js';
import { PublicSignupController } from './public-signup.controller.js';
import { PublicSignupService } from './public-signup.service.js';

@Module({
  controllers: [PublicSignupController],
  providers: [PasswordHasher, PublicSignupService],
})
export class PublicSignupModule {}
