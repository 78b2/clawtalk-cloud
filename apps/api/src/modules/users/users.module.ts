import { Module } from '@nestjs/common';
import { PasswordHasher } from '../auth/password-hasher.js';
import { BillingModule } from '../billing/billing.module.js';
import { UsersController } from './users.controller.js';
import { UsersService } from './users.service.js';

@Module({
  imports: [BillingModule],
  controllers: [UsersController],
  providers: [PasswordHasher, UsersService],
  exports: [UsersService],
})
export class UsersModule {}
