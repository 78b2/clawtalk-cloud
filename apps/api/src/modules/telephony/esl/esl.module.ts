import { Module } from '@nestjs/common';
import { CallEventSource } from '../../../common/contracts/index.js';
import { EslBridgeService } from './esl-bridge.service.js';
import { EslCommands } from './esl-commands.js';
import { PlaybackCompletion } from './playback-completion.js';

@Module({
  providers: [
    EslBridgeService,
    { provide: CallEventSource, useExisting: EslBridgeService },
    {
      provide: EslCommands,
      inject: [EslBridgeService],
      useFactory: (bridge: EslBridgeService) =>
        new EslCommands({
          api: (node, cmd) => bridge.api(node, cmd),
          bgapi: (node, cmd) => bridge.bgapi(node, cmd),
        }),
    },
    {
      provide: PlaybackCompletion,
      inject: [EslBridgeService],
      useFactory: (bridge: EslBridgeService) => new PlaybackCompletion(bridge),
    },
  ],
  exports: [EslBridgeService, CallEventSource, EslCommands, PlaybackCompletion],
})
export class EslModule {}
