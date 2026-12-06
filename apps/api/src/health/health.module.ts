import { Module } from '@nestjs/common';
import { EslModule } from '../modules/telephony/esl/esl.module.js';
import { HealthController } from './health.controller.js';

/** Exposes unauthenticated `/health` with Postgres and ESL liveness (spec 21 WP4). */
@Module({
  imports: [EslModule],
  controllers: [HealthController],
})
export class HealthModule {}
