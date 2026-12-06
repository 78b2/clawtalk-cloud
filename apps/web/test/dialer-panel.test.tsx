// Sprint 8 tasks 8.3 to 8.5 — the agent's dialer panel. The server decides; the panel shows what it is told.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DialerStatusRecord } from '@azidtalk/shared-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/lib/api/client';
import { DialerPanel, type DialerApi } from '../src/components/dialer/dialer-panel';

const CAMPAIGN = '5b1f1a8e-2f0b-4c57-9d3a-0e6f3c1a7b21';

type MockedApi = { [K in keyof DialerApi]: ReturnType<typeof vi.fn> };

function status(overrides: Partial<DialerStatusRecord> = {}): DialerStatusRecord {
  return {
    campaignId: CAMPAIGN,
    state: 'RUNNING',
    queued: 4,
    inFlight: 1,
    session: null,
    ...overrides,
  };
}

function apiWith(current: DialerStatusRecord): MockedApi {
  return {
    dialerStatus: vi.fn(() => Promise.resolve(current)),
    dialerStart: vi.fn(() => Promise.resolve(current)),
    dialerPause: vi.fn(() => Promise.resolve(current)),
    dialerStop: vi.fn(() => Promise.resolve(current)),
    dialerVoicemailDrop: vi.fn(() => Promise.resolve({ status: 'dropped' as const })),
  };
}

function isDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement).disabled;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('8.4 dialer panel: countdown and next contact', () => {
  it('shows the server countdown while the agent is counting down, and no voicemail drop', async () => {
    const api = apiWith(
      status({
        session: { phase: 'COUNTDOWN', nextDialAt: new Date(Date.now() + 5000).toISOString(), contact: null },
      }),
    );
    render(<DialerPanel campaignId={CAMPAIGN} api={api as unknown as DialerApi} pollMs={60_000} />);

    const countdown = await screen.findByTestId('dialer-countdown');
    expect(countdown.textContent).toMatch(/Dialing in [45]s/);
    expect(screen.queryByRole('button', { name: 'Voicemail drop' })).toBeNull();
  });

  it('shows the contact card and the voicemail drop during a call, and reports a successful drop', async () => {
    const api = apiWith(
      status({
        session: {
          phase: 'IN_CALL',
          nextDialAt: null,
          contact: { contactId: 'c-1', fullName: 'Jane Doe', phoneNumber: '+15550199', customFields: { company: 'Acme' } },
        },
      }),
    );
    render(<DialerPanel campaignId={CAMPAIGN} api={api as unknown as DialerApi} pollMs={60_000} />);

    const card = await screen.findByTestId('dialer-contact');
    expect(card.textContent).toContain('Jane Doe');
    expect(card.textContent).toContain('+15550199');
    expect(screen.queryByTestId('dialer-countdown')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Voicemail drop' }));
    await waitFor(() => expect(api.dialerVoicemailDrop).toHaveBeenCalledWith(CAMPAIGN));
    expect(await screen.findByText(/Voicemail dropped/)).toBeTruthy();
  });

  it('a refused voicemail drop says the call is still connected, and does not claim the line was freed', async () => {
    const api = apiWith(
      status({
        session: {
          phase: 'IN_CALL',
          nextDialAt: null,
          contact: { contactId: 'c-1', fullName: 'Jane Doe', phoneNumber: '+15550199', customFields: {} },
        },
      }),
    );
    api.dialerVoicemailDrop.mockRejectedValueOnce(new ApiClientError('playback_unavailable', 503, 'playback_unavailable'));
    render(<DialerPanel campaignId={CAMPAIGN} api={api as unknown as DialerApi} pollMs={60_000} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Voicemail drop' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Your call is still connected');
    expect(screen.queryByText(/Voicemail dropped/)).toBeNull();
  });
});

describe('8.3 dialer panel: start, pause, stop', () => {
  it('start is offered when the campaign is stopped, and pause and stop are not', async () => {
    const api = apiWith(status({ state: 'STOPPED', queued: 4 }));
    render(<DialerPanel campaignId={CAMPAIGN} api={api as unknown as DialerApi} pollMs={60_000} />);

    const start = await screen.findByRole('button', { name: 'Start' });
    await waitFor(() => expect(isDisabled(start)).toBe(false));
    expect(isDisabled(screen.getByRole('button', { name: 'Pause' }))).toBe(true);
    expect(isDisabled(screen.getByRole('button', { name: 'Stop' }))).toBe(true);

    fireEvent.click(start);
    await waitFor(() => expect(api.dialerStart).toHaveBeenCalledWith(CAMPAIGN));
  });
});
