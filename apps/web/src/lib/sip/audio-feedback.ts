// Web Audio API synthesizer for incoming ringtone and DTMF keypad tones. Safe no-op in headless/SSR.

const DTMF_FREQS: Readonly<Record<string, readonly [number, number]>> = {
  '1': [697, 1209],
  '2': [697, 1336],
  '3': [697, 1477],
  A: [697, 1633],
  '4': [770, 1209],
  '5': [770, 1336],
  '6': [770, 1477],
  B: [770, 1633],
  '7': [852, 1209],
  '8': [852, 1336],
  '9': [852, 1477],
  C: [852, 1633],
  '*': [941, 1209],
  '0': [941, 1336],
  '#': [941, 1477],
  D: [941, 1633],
};

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

export class AudioFeedback {
  private ctx: AudioContext | null = null;
  private ringTimer: ReturnType<typeof setInterval> | undefined;
  private ringing = false;

  private ensureContext(): AudioContext | null {
    if (!this.ctx) this.ctx = getAudioContext();
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => undefined);
    }
    return this.ctx;
  }

  playDtmf(digit: string): void {
    const freqs = DTMF_FREQS[digit.toUpperCase()];
    if (!freqs) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      gain.connect(ctx.destination);

      for (const f of freqs) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(f, now);
        osc.connect(gain);
        osc.start(now);
        osc.stop(now + 0.14);
      }
    } catch {
      // Ignore blocked audio autoplay in headless tests.
    }
  }

  startRingtone(): void {
    if (this.ringing) return;
    this.ringing = true;
    const burst = () => {
      if (!this.ringing) return;
      const ctx = this.ensureContext();
      if (!ctx) return;
      try {
        const now = ctx.currentTime;
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0.06, now);
        gain.gain.setValueAtTime(0.06, now + 0.35);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
        gain.connect(ctx.destination);
        for (const f of [440, 480]) {
          const osc = ctx.createOscillator();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(f, now);
          osc.connect(gain);
          osc.start(now);
          osc.stop(now + 0.45);
        }
      } catch {
        // Autoplay may be blocked before gesture.
      }
    };
    burst();
    this.ringTimer = setInterval(burst, 1_800);
  }

  stopRingtone(): void {
    this.ringing = false;
    if (this.ringTimer !== undefined) {
      clearInterval(this.ringTimer);
      this.ringTimer = undefined;
    }
  }

  dispose(): void {
    this.stopRingtone();
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}
