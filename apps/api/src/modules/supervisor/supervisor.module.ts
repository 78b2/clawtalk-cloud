import { Module } from '@nestjs/common';
import { EslModule } from '../telephony/esl/esl.module.js';
import { SupervisorController } from './supervisor.controller.js';
import { SupervisorService } from './supervisor.service.js';

/** Sprint 7 supervisor controls (spec 25): listen, whisper and barge through the ESL bridge. */
@Module({
  imports: [EslModule],
  controllers: [SupervisorController],
  providers: [SupervisorService],
})
export class SupervisorModule {}
