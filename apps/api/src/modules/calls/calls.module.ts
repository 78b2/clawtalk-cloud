import { Module } from '@nestjs/common';
import { EslModule } from '../telephony/esl/esl.module.js';
import { CallsController } from './calls.controller.js';
import { CdrWriter } from './cdr-writer.service.js';

@Module({
  imports: [EslModule],
  controllers: [CallsController],
  providers: [CdrWriter],
  exports: [CdrWriter],
})
export class CallsModule {}
