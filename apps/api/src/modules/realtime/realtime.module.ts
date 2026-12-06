import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { EslModule } from '../telephony/esl/esl.module.js';
import { RealtimeGateway } from './realtime.gateway.js';

@Module({
  imports: [AuthModule, EslModule],
  providers: [RealtimeGateway],
  exports: [RealtimeGateway],
})
export class RealtimeModule {}
