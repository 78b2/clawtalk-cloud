/**
 * Playback completion (Sprint 12, vault 36): tells when a `uuid_broadcast ... bleg` prompt has finished on the lead leg of
 * an agent call, so the voicemail drop can hang up the agent leg only after the message has played.
 *
 * Keyed on the channel UUID. The lead leg carries `variable_azid_call_id` (the agent call id, set by the PSTN originate's
 * bridge), so a PLAYBACK_STOP is matched to its call by that variable, and the agent leg's own playbacks are ignored.
 * The wait is bounded: no stop in time rejects with `PlaybackTimeoutError`, and the caller then hangs up nothing.
 */

export const PLAYBACK_TIMEOUT_MS = 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PlaybackTimeoutError extends Error {
  readonly code = 'playback_timeout';

  constructor() {
    super('playback did not finish within the bound');
    this.name = 'PlaybackTimeoutError';
  }
}

export type RawEventListener = (raw: Record<string, unknown>, node: string) => void;

/** What the waiter needs from the ESL bridge: every raw event, and the PLAYBACK_STOP subscription. */
export interface PlaybackEventChannel {
  watchRawEvents(listener: RawEventListener): () => void;
  ensurePlaybackEvents(node: string): Promise<void>;
}

export interface PlaybackWatch {
  /** Resolves on the lead leg's PLAYBACK_STOP; rejects with `PlaybackTimeoutError` after the bound. */
  readonly stopped: Promise<void>;
  /** Releases the listener and the timer. Safe to call more than once. */
  dispose(): void;
}

/** True only for a PLAYBACK_STOP on a channel other than the agent leg, of the call `callId`. */
function isLeadStop(raw: Record<string, unknown>, callId: string): boolean {
  if (raw['Event-Name'] !== 'PLAYBACK_STOP') return false;
  const leg = typeof raw['Unique-ID'] === 'string' ? raw['Unique-ID'].toLowerCase() : '';
  const call = typeof raw['variable_azid_call_id'] === 'string' ? raw['variable_azid_call_id'].toLowerCase() : '';
  return call === callId && leg !== '' && leg !== callId;
}

export class PlaybackCompletion {
  constructor(
    private readonly channel: PlaybackEventChannel,
    private readonly defaultTimeoutMs: number = PLAYBACK_TIMEOUT_MS,
  ) {}

  /** Subscribes the node to PLAYBACK_STOP (idempotent per connection). Await it before the playback command. */
  prepare(node: string): Promise<void> {
    return this.channel.ensurePlaybackEvents(node);
  }

  /**
   * Starts listening for the stop of the playback on the lead leg of `agentCallId`. Call it BEFORE the playback command is
   * sent, so a PLAYBACK_STOP that arrives right after `+OK` cannot be missed.
   */
  watch(node: string, agentCallId: string, timeoutMs: number = this.defaultTimeoutMs): PlaybackWatch {
    if (!UUID_RE.test(agentCallId)) throw new TypeError('Invalid channel UUID');
    const callId = agentCallId.toLowerCase();
    let timer: NodeJS.Timeout | undefined;
    let remove: () => void = () => undefined;

    const stopped = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => {
        remove();
        reject(new PlaybackTimeoutError());
      }, timeoutMs);
      remove = this.channel.watchRawEvents((raw, eventNode) => {
        if (eventNode !== node || !isLeadStop(raw, callId)) return;
        clearTimeout(timer);
        remove();
        resolve();
      });
    });
    // A watch that is disposed is never awaited: keep its rejection from surfacing as an unhandled one.
    stopped.catch(() => undefined);

    return {
      stopped,
      dispose: () => {
        clearTimeout(timer);
        remove();
      },
    };
  }
}
