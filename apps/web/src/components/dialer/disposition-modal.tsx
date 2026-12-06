'use client';

// Sprint 8 task 8.6 / 8.7: the mandatory disposition gate. It cannot be closed by the user (no close button, no Escape,
// no overlay click). The dialer keeps the next call locked until `onSaved` has run.
import * as React from 'react';
import { DISPOSITION_CODES, type DispositionCode, type DispositionRecord, type RecordDispositionRequest } from '@azidtalk/shared-types';
import { ApiClientError } from '../../lib/api/client';
import { Button } from '../ui/button';

const LABELS: Record<DispositionCode, string> = {
  SALE: 'Sale made',
  INTERESTED: 'Interested (follow-up)',
  CALLBACK: 'Schedule callback',
  NOT_INTERESTED: 'Not interested',
  DNC: 'Do not call (DNC)',
  NO_ANSWER: 'No answer / busy',
};

/** Messages per server error code. Anything unexpected reads as a retryable failure. */
const ERROR_TEXT: Record<string, string> = {
  already_dispositioned: 'This call already has an outcome.',
  callback_format: 'Enter the callback as a date and time.',
  callback_in_past: 'That callback time has already passed.',
  callback_too_far: 'A callback can be booked up to 30 days ahead.',
  callback_nonexistent_time: 'That time does not exist in the tenant time zone (clocks change). Pick another time.',
  not_found: 'This campaign or call is no longer available.',
  unavailable: 'Could not save the outcome. Check the connection and try again.',
};

export interface DispositionModalProps {
  /** Show while a campaign call is waiting for its outcome. The parent sets it to false only after `onSaved`. */
  open: boolean;
  callUuid: string;
  campaignId: string;
  contactId: string;
  contactName?: string;
  /** The tenant's IANA time zone. A callback time is entered in it. */
  tenantTimeZone: string;
  /** Saves the outcome. The dialer passes `(request) => apiClient.recordDisposition(request)`. */
  onSubmit: (request: RecordDispositionRequest) => Promise<DispositionRecord>;
  /** Called once, with the stored record, after the server has accepted the outcome. */
  onSaved: (record: DispositionRecord) => void;
}

function messageFor(err: unknown): string {
  if (err instanceof ApiClientError && err.code !== null && ERROR_TEXT[err.code] !== undefined) return ERROR_TEXT[err.code]!;
  return ERROR_TEXT.unavailable!;
}

export function DispositionModal(props: DispositionModalProps) {
  const { open, callUuid, campaignId, contactId, contactName, tenantTimeZone, onSubmit, onSaved } = props;
  const [selected, setSelected] = React.useState<DispositionCode | null>(null);
  const [callbackAt, setCallbackAt] = React.useState('');
  const [dncConfirmed, setDncConfirmed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // Set synchronously, so a double click cannot send the outcome twice.
  const inFlight = React.useRef(false);
  // A new call starts with a clean form: reset while rendering when the call changes.
  const [formCall, setFormCall] = React.useState(callUuid);
  if (formCall !== callUuid) {
    setFormCall(callUuid);
    setSelected(null);
    setCallbackAt('');
    setDncConfirmed(false);
    setError(null);
  }

  if (!open) return null;

  const ready = selected !== null && (selected !== 'CALLBACK' || callbackAt !== '') && (selected !== 'DNC' || dncConfirmed);

  async function submit() {
    if (inFlight.current || selected === null || !ready) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const request: RecordDispositionRequest = {
      callUuid,
      campaignId,
      contactId,
      disposition: selected,
      ...(selected === 'CALLBACK' ? { callbackAt } : {}),
    };
    try {
      const record = await onSubmit(request);
      onSaved(record);
    } catch (err) {
      setError(messageFor(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="disposition-title"
        aria-describedby="disposition-help"
        className="w-full max-w-md rounded-xl border border-slate-800 bg-slate-950 p-6 text-white shadow-xl"
      >
        <h2 id="disposition-title" className="text-lg font-semibold">
          Call outcome required
        </h2>
        <p id="disposition-help" className="mt-1 text-sm text-slate-400">
          {contactName ? `${contactName}: ` : ''}choose an outcome. The next call cannot be dialed until you do.
        </p>

        <div role="group" aria-label="Outcome" className="mt-4 grid grid-cols-1 gap-2">
          {DISPOSITION_CODES.map((code) => (
            <Button
              key={code}
              type="button"
              variant={selected === code ? 'default' : 'outline'}
              aria-pressed={selected === code}
              disabled={busy}
              onClick={() => setSelected(code)}
              className="justify-start"
            >
              {LABELS[code]}
            </Button>
          ))}
        </div>

        {selected === 'CALLBACK' && (
          <div className="mt-4 flex flex-col gap-1">
            <label htmlFor="callback-at" className="text-sm font-medium">
              Callback time (tenant time zone: {tenantTimeZone})
            </label>
            <input
              id="callback-at"
              type="datetime-local"
              step={60}
              required
              value={callbackAt}
              disabled={busy}
              onChange={(e) => setCallbackAt(e.target.value)}
              className="rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-sm"
            />
            <p className="text-xs text-slate-500">Up to 30 days ahead, and later than now.</p>
          </div>
        )}

        {selected === 'DNC' && (
          <label className="mt-4 flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={dncConfirmed}
              disabled={busy}
              onChange={(e) => setDncConfirmed(e.target.checked)}
              className="mt-1"
            />
            <span>This adds the number to the campaign&apos;s Do Not Call list. It will not be dialed again in this campaign.</span>
          </label>
        )}

        {error !== null && (
          <p role="alert" className="mt-4 text-sm text-rose-400">
            {error}
          </p>
        )}

        <div className="mt-6 flex justify-end">
          <Button type="button" onClick={() => void submit()} disabled={!ready || busy}>
            {busy ? 'Saving...' : 'Save outcome'}
          </Button>
        </div>
      </div>
    </div>
  );
}
