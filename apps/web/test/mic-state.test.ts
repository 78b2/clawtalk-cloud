// Spec 21 §17 — no-microphone fallback: `deriveMicState` maps each getUserMedia outcome to a mic state (U).
//
// CONTRACT (QA, Sprint 3) for WP8 (`apps/web/src/lib/sip/mic-state.ts`), pure (no sip.js, no DOM access):
//   export type MicState = 'live' | 'muted' | 'unavailable' | 'denied';
//   export function deriveMicState(input: { error: unknown; muted: boolean }): MicState
//     - `error` is what getUserMedia rejected with (a DOMException, an Error, or anything), or null/undefined on success.
//     - It reads ONLY `error.name` (never the message: browsers localise it).
//     - success: `muted ? 'muted' : 'live'`.
//     - NotFoundError, OverconstrainedError (and the legacy Chrome names DevicesNotFoundError,
//       ConstraintNotSatisfiedError) -> 'unavailable'   (call proceeds receive-only, §17).
//     - NotAllowedError, SecurityError (and legacy PermissionDeniedError) -> 'denied'   (receive-only + message, §17).
//     - Anything else (NotReadableError = device busy, AbortError, TypeError, a string, an object without `name`)
//       -> 'unavailable': the mic cannot be used, and it is not a permission problem.
//     - `muted` is ignored when there is an error (there is no track to mute).
//   export const MIC_DENIED_MESSAGE = 'Microphone permission denied: listening only';
//   export function micStateHint(state: MicState): string | null
//     - 'unavailable' -> a short human hint that mentions a headset and the Windows privacy settings; others -> null
//       except 'denied' -> MIC_DENIED_MESSAGE.
import { describe, expect, it } from 'vitest';

type MicState = 'live' | 'muted' | 'unavailable' | 'denied';
interface MicStateModule {
  readonly deriveMicState: (input: { error: unknown; muted: boolean }) => MicState;
  readonly micStateHint: (state: MicState) => string | null;
  MIC_DENIED_MESSAGE: string;
}
// Runtime import (not statically analysed by Vite), so each test fails on its own while the module is missing (TDD red).
const MIC_STATE_MODULE = '../src/lib/sip/mic-state';
const load = () => import(/* @vite-ignore */ MIC_STATE_MODULE) as Promise<MicStateModule>;

const domError = (name: string, message = 'localised text that must not matter') => {
  // jsdom has DOMException; build it the way browsers do (name is read-only on real DOMExceptions).
  return new DOMException(message, name);
};

describe('3 deriveMicState (§17 no-microphone fallback)', () => {
  it('success -> live, or muted when the user muted', async () => {
    const { deriveMicState } = await load();
    expect(deriveMicState({ error: null, muted: false })).toBe('live');
    expect(deriveMicState({ error: undefined, muted: false })).toBe('live');
    expect(deriveMicState({ error: null, muted: true })).toBe('muted');
  });

  it('no input device (NotFoundError, OverconstrainedError and the legacy Chrome names) -> unavailable', async () => {
    const { deriveMicState } = await load();
    for (const name of ['NotFoundError', 'OverconstrainedError', 'DevicesNotFoundError', 'ConstraintNotSatisfiedError']) {
      expect(deriveMicState({ error: domError(name), muted: false }), name).toBe('unavailable');
      // `muted` is irrelevant without a track.
      expect(deriveMicState({ error: domError(name), muted: true }), `${name} muted`).toBe('unavailable');
    }
  });

  it('permission denied (NotAllowedError, SecurityError, legacy PermissionDeniedError) -> denied', async () => {
    const { deriveMicState } = await load();
    for (const name of ['NotAllowedError', 'SecurityError', 'PermissionDeniedError']) {
      expect(deriveMicState({ error: domError(name), muted: false }), name).toBe('denied');
      expect(deriveMicState({ error: domError(name), muted: true }), `${name} muted`).toBe('denied');
    }
  });

  it('reads only `name`: a plain Error/object with the same name maps the same, and the message never matters', async () => {
    const { deriveMicState } = await load();
    const plain = Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' });
    expect(deriveMicState({ error: plain, muted: false })).toBe('unavailable');
    expect(deriveMicState({ error: { name: 'NotAllowedError' }, muted: false })).toBe('denied');
    // The user's real failure text (§17) under a different name is NOT treated as "not found" by message sniffing.
    expect(deriveMicState({ error: domError('NotAllowedError', 'Requested device not found'), muted: false })).toBe('denied');
  });

  it('any other failure (device busy, abort, garbage) -> unavailable, never live', async () => {
    const { deriveMicState } = await load();
    for (const error of [domError('NotReadableError'), domError('AbortError'), new TypeError('bad constraints'), 'boom', { foo: 1 }, 42]) {
      expect(deriveMicState({ error, muted: false }), JSON.stringify(error)).toBe('unavailable');
    }
  });

  it('hints: denied shows the §17 message; unavailable mentions a headset and Windows privacy settings; live/muted none', async () => {
    const { MIC_DENIED_MESSAGE, micStateHint } = await load();
    expect(MIC_DENIED_MESSAGE).toBe('Microphone permission denied: listening only');
    expect(micStateHint('denied')).toBe(MIC_DENIED_MESSAGE);
    const hint = micStateHint('unavailable');
    expect(hint).toMatch(/headset/i);
    expect(hint).toMatch(/windows/i);
    expect(hint).toMatch(/privacy/i);
    expect(micStateHint('live')).toBeNull();
    expect(micStateHint('muted')).toBeNull();
  });
});
