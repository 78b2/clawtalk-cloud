'use client';

// Sprint 8 tasks 8.3 to 8.5: the agent's power dialer controls for one campaign. Start, pause and stop; the next
// contact card; the countdown; and the one-click voicemail drop during a call. The SERVER owns the pause, the
// contact order and the DNC decision. The countdown shown here is only a display of `session.nextDialAt`.
import * as React from 'react';
import type { DialerStatusRecord, VoicemailDropResponse } from '@azidtalk/shared-types';
import { ApiClientError } from '../../lib/api/client';
import { Button } from '../ui/button';

/** The four dialer calls the panel makes. `ApiClient` satisfies it. */
export interface DialerApi {
  dialerStatus(campaignId: string): Promise<DialerStatusRecord>;
  dialerStart(campaignId: string): Promise<DialerStatusRecord>;
  dialerPause(campaignId: string): Promise<DialerStatusRecord>;
  dialerStop(campaignId: string): Promise<DialerStatusRecord>;
  dialerVoicemailDrop(campaignId: string): Promise<VoicemailDropResponse>;
}

export interface DialerPanelProps {
  campaignId: string;
  api: DialerApi;
  /** How often the status is re-read from the server. */
  pollMs?: number;
}

/** Messages per server error code (the API maps every dialer failure to `{ error: code }`). */
const ERROR_TEXT: Readonly<Record<string, string>> = {
  forbidden: 'You are not in this campaign agent group.',
  not_found: 'This campaign is no longer available.',
  campaign_not_ready: 'This campaign cannot dial yet. It is not active, or it has no agent group.',
  no_active_call: 'There is no call to drop a voicemail on.',
  voicemail_audio_invalid: 'The campaign voicemail is not a valid prompt. Ask an admin to fix it.',
  playback_unavailable: 'Voicemail drop is not available yet. Your call is still connected.',
  unavailable: 'Could not reach the dialer. Try again.',
};

const STATE_TEXT: Readonly<Record<DialerStatusRecord['state'], string>> = {
  IDLE: 'Not started',
  RUNNING: 'Running',
  PAUSED: 'Paused',
  STOPPED: 'Stopped',
};

function messageFor(err: unknown): string {
  if (err instanceof ApiClientError && err.code !== null && ERROR_TEXT[err.code] !== undefined) {
    return ERROR_TEXT[err.code]!;
  }
  return ERROR_TEXT.unavailable!;
}

/** Whole seconds until `iso`, never negative. Null when there is no countdown. */
function secondsUntil(iso: string | null, nowMs: number): number | null {
  if (iso === null) return null;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

export function DialerPanel({ campaignId, api, pollMs = 2000 }: DialerPanelProps) {
  const [status, setStatus] = React.useState<DialerStatusRecord | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  // Set synchronously, so a double click cannot send the same action twice.
  const inFlight = React.useRef(false);

  const refresh = React.useCallback(async () => {
    try {
      setStatus(await api.dialerStatus(campaignId));
      setError(null);
    } catch (err) {
      setError(messageFor(err));
    }
  }, [api, campaignId]);

  React.useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const next = await api.dialerStatus(campaignId);
        if (active) {
          setStatus(next);
          setError(null);
        }
      } catch (err) {
        if (active) setError(messageFor(err));
      }
    };
    void load();
    const poll = setInterval(() => void load(), pollMs);
    const tick = setInterval(() => setNowMs(Date.now()), 250);
    return () => {
      active = false;
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [api, campaignId, pollMs]);

  const act = async (fn: () => Promise<DialerStatusRecord | VoicemailDropResponse>): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fn();
      if ('state' in res) setStatus(res);
      else setNotice('Voicemail dropped. Your line is free for the next contact.');
      setError(null);
      await refresh();
    } catch (err) {
      setError(messageFor(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const state = status?.state ?? 'IDLE';
  const session = status?.session ?? null;
  const countdown = session?.phase === 'COUNTDOWN' ? secondsUntil(session.nextDialAt, nowMs) : null;
  const contact = session?.contact ?? null;

  return (
    <section aria-label="Power dialer" className="flex flex-col gap-4 rounded-xl border bg-card p-4 text-card-foreground">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Power dialer</h2>
          <p className="text-xs text-muted-foreground" data-testid="dialer-state">
            {STATE_TEXT[state]}
            {status ? ` · ${status.queued} queued · ${status.inFlight} in progress` : ''}
          </p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" onClick={() => void act(() => api.dialerStart(campaignId))} disabled={busy || state === 'RUNNING'}>
            Start
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void act(() => api.dialerPause(campaignId))}
            disabled={busy || state !== 'RUNNING'}
          >
            Pause
          </Button>
          <Button
            size="sm"
            variant="destructive"
            onClick={() => void act(() => api.dialerStop(campaignId))}
            disabled={busy || state === 'IDLE' || state === 'STOPPED'}
          >
            Stop
          </Button>
        </div>
      </header>

      {countdown !== null && (
        <p role="status" className="rounded-md bg-amber-500/10 px-3 py-2 text-sm text-amber-700" data-testid="dialer-countdown">
          Dialing in {countdown}s
        </p>
      )}
      {session?.phase === 'WAITING' && (
        <p role="status" className="text-sm text-muted-foreground">
          Waiting for a free agent or the next due contact.
        </p>
      )}

      {contact ? (
        <div className="flex flex-col gap-1 rounded-md border p-3" data-testid="dialer-contact">
          <span className="text-xs uppercase tracking-wide text-muted-foreground">Next contact</span>
          <span className="text-base font-semibold">{contact.fullName || 'Unnamed contact'}</span>
          <span className="font-mono text-sm">{contact.phoneNumber}</span>
          {Object.entries(contact.customFields).map(([k, v]) => (
            <span key={k} className="text-xs text-muted-foreground">
              {k}: {v}
            </span>
          ))}
        </div>
      ) : null}

      {session?.phase === 'IN_CALL' && (
        <Button
          variant="outline"
          onClick={() => void act(() => api.dialerVoicemailDrop(campaignId))}
          disabled={busy}
          aria-label="Voicemail drop"
        >
          Voicemail drop
        </Button>
      )}

      {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
