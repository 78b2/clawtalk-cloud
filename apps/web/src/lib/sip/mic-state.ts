// Microphone state for the Softphone (spec 21 §17, the no-microphone fallback). Pure: no sip.js and no DOM access.
// A failed getUserMedia never stops a call. The Softphone continues receive-only, and this module says why.

export type MicState = 'live' | 'muted' | 'unavailable' | 'denied';

export const MIC_DENIED_MESSAGE = 'Microphone permission denied: listening only';

export const MIC_UNAVAILABLE_HINT =
  'No microphone found: listening only. Connect a headset, or allow microphone access in Windows privacy settings.';

/** getUserMedia error names that mean the user or the browser refused access. Legacy Chrome name included. */
const DENIED = new Set(['NotAllowedError', 'SecurityError', 'PermissionDeniedError']);

/**
 * Maps a getUserMedia outcome to a mic state. Reads only `error.name`, never the message (browsers localise it).
 * Every failure that is not a permission refusal, including no device, a busy device, an abort or a garbage value,
 * is `unavailable`. `muted` only matters when there is a track to mute.
 */
export function deriveMicState({ error, muted }: { error: unknown; muted: boolean }): MicState {
  if (error === null || error === undefined) return muted ? 'muted' : 'live';
  const name = typeof error === 'object' && 'name' in error ? error.name : undefined;
  return typeof name === 'string' && DENIED.has(name) ? 'denied' : 'unavailable';
}

/** A short human hint for the states that need one; null for `live` and `muted`. */
export function micStateHint(state: MicState): string | null {
  if (state === 'denied') return MIC_DENIED_MESSAGE;
  if (state === 'unavailable') return MIC_UNAVAILABLE_HINT;
  return null;
}
