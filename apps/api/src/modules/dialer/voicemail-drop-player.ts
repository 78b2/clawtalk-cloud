import { Inject, Injectable } from '@nestjs/common';
import { EslCommands } from '../telephony/esl/esl-commands.js';
import { PlaybackCompletion, PlaybackTimeoutError, type PlaybackWatch } from '../telephony/esl/playback-completion.js';
import { DialerError, PlaybackUnavailableError, VoicemailDropPlayer, type VoicemailDropRequest } from './dialer-ports.js';

/**
 * The real voicemail playback (task 8.5, Sprint 12): `uuid_broadcast <agent call> <audio> bleg` plays the closed-alphabet
 * prompt to the lead leg, and the promise resolves only on that leg's PLAYBACK_STOP. The listener is registered before the
 * playback command is sent, so a fast stop cannot be missed, and it is always released.
 *
 * - Audio outside the closed alphabet -> `voicemail_audio_invalid` (nothing is sent).
 * - FreeSWITCH refused the command, or the node is not connected -> `playback_unavailable`.
 * - No stop within the bound -> `playback_timeout`.
 * In every case the rejection stops the dialer before it hangs up the agent leg.
 */
@Injectable()
export class EslVoicemailDropPlayer extends VoicemailDropPlayer {
  constructor(
    @Inject(EslCommands) private readonly commands: EslCommands,
    @Inject(PlaybackCompletion) private readonly completion: PlaybackCompletion,
  ) {
    super();
  }

  async play(request: VoicemailDropRequest): Promise<void> {
    let watch: PlaybackWatch;
    try {
      watch = this.completion.watch(request.node, request.agentCallId);
    } catch {
      throw new PlaybackUnavailableError();
    }
    try {
      await this.completion.prepare(request.node);
      await this.commands.playToLead(request.node, request.agentCallId, request.audio);
      await watch.stopped;
    } catch (err) {
      if (err instanceof PlaybackTimeoutError) throw new DialerError('playback_timeout', 'playback did not finish in time');
      if (err instanceof TypeError) throw new DialerError('voicemail_audio_invalid', 'voicemail audio is outside the closed alphabet');
      throw new PlaybackUnavailableError();
    } finally {
      watch.dispose();
    }
  }
}
