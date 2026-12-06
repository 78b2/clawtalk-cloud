// Sprint 4 UI & client unit tests (AudioFeedback, ApiClient bearer isolation, Softphone snapshot shape).
import { describe, expect, it, vi } from 'vitest';
import { AudioFeedback } from '../src/lib/sip/audio-feedback';
import { ApiClient } from '../src/lib/api/client';
import { IDLE_SNAPSHOT } from '../src/lib/sip/softphone';
import { AgentStatus } from '@azidtalk/shared-types';

describe('Sprint 4 web utilities', () => {
  it('AudioFeedback handles missing AudioContext cleanly', () => {
    const fb = new AudioFeedback();
    expect(() => fb.startRingtone()).not.toThrow();
    expect(() => fb.playDtmf('#')).not.toThrow();
    expect(() => fb.stopRingtone()).not.toThrow();
    expect(() => fb.dispose()).not.toThrow();
  });

  it('ApiClient sends Bearer token and never sets credentials: include', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify([]), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const fakeStore = { getAccessToken: () => Promise.resolve('jwt-token-123') } as never;
      const client = new ApiClient('http://localhost:4000/', fakeStore);
      await client.listPresence();
      await client.setMyStatus(AgentStatus.BUSY);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const call of fetchMock.mock.calls as unknown as Array<[string, RequestInit]>) {
        expect((call[1].headers as Record<string, string>).Authorization).toBe('Bearer jwt-token-123');
        expect(call[1].credentials).toBeUndefined();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('IDLE_SNAPSHOT exposes clean Sprint 4 hold, DTMF, and transfer defaults', () => {
    expect(IDLE_SNAPSHOT.held).toBe(false);
    expect(IDLE_SNAPSHOT.transferState).toBe('idle');
    expect(IDLE_SNAPSHOT.consultCall).toBe('none');
    expect(IDLE_SNAPSHOT.dtmfLog).toBe('');
  });
});
