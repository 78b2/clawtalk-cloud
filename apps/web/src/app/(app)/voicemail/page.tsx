'use client';

// `/voicemail` (Sprint 5): voicemails and, for supervisors, call recordings. Audio is fetched with the Bearer token and
// played from a blob: URL, so no media link is ever usable without a session.
import { useEffect, useState } from 'react';
import { UserRole, type CallRecordingRecord, type VoicemailRecord } from '@azidtalk/shared-types';
import { Disc, Voicemail } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { describeApiError } from '../../../lib/api/errors';

const message = (err: unknown) => describeApiError(err);

function AudioButton({ path, onPlay }: { path: string; onPlay?: () => void }) {
  const { apiClient } = useSoftphone();
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');

  useEffect(() => {
    if (!url) return;
    return () => URL.revokeObjectURL(url);
  }, [url]);

  if (url) return <audio data-testid="audio-player" controls autoPlay src={url} className="h-9" />;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={state === 'loading'}
      onClick={() => {
        setState('loading');
        apiClient
          .fetchAudio(path)
          .then((blob) => {
            setUrl(URL.createObjectURL(blob));
            onPlay?.();
          })
          .catch(() => setState('failed'));
      }}
    >
      {state === 'loading' ? 'Loading…' : state === 'failed' ? 'Try again' : 'Play'}
    </Button>
  );
}

export default function VoicemailPage() {
  const { user } = useAuth();
  const { apiClient, voicemailCount } = useSoftphone();
  const canSeeRecordings = user.role !== UserRole.AGENT;
  const [voicemails, setVoicemails] = useState<readonly VoicemailRecord[] | null>(null);
  /** `null` until the list answers: an empty list is only shown once it has loaded. */
  const [recordings, setRecordings] = useState<readonly CallRecordingRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([apiClient.listVoicemails(), canSeeRecordings ? apiClient.listRecordings() : Promise.resolve([])])
      .then(([vm, rec]) => {
        if (cancelled) return;
        setVoicemails(vm);
        setRecordings(rec);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(message(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, canSeeRecordings, voicemailCount]);

  const markListened = (id: string) => {
    void apiClient
      .markVoicemail(id, true)
      .then((next) => setVoicemails((prev) => prev?.map((v) => (v.id === id ? next : v)) ?? null))
      .catch((err: unknown) => setError(message(err)));
  };

  return (
    <section className="space-y-6">
      <header className="surface-card flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <Voicemail className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Voicemail & Recordings</h1>
            <p className="text-xs text-muted-foreground">Authenticated S3/Garage audio playback for caller messages and recorded calls.</p>
          </div>
        </div>
      </header>

      {error && (
        <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}

      <div className="surface-card space-y-3 p-5">
        <h2 className="text-sm font-semibold">Voicemail Inbox</h2>
        {voicemails === null && !error && <p className="py-4 text-sm text-muted-foreground">Loading voicemail…</p>}
        <ul data-testid="voicemail-list" className="divide-y divide-border">
          {voicemails?.map((v) => (
            <li key={v.id} data-testid="voicemail-row" data-listened={v.listened} className="flex flex-wrap items-center justify-between gap-4 py-3 text-sm">
              <div className="flex flex-wrap items-center gap-3">
                <span aria-label={v.listened ? 'Listened' : 'New'} className={`size-2.5 rounded-full ${v.listened ? 'bg-zinc-400' : 'bg-primary'}`} />
                <span className="font-mono font-semibold">{v.callerNumber}</span>
                <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">DID {v.didNumber}</span>
                <span className="text-xs text-muted-foreground">{new Date(v.createdAt).toLocaleString()}</span>
                <span className="font-mono text-xs text-muted-foreground tabular-nums">{v.durationSec}s</span>
              </div>
              <AudioButton path={`/voicemails/${v.id}/audio`} onPlay={() => markListened(v.id)} />
            </li>
          ))}
          {voicemails?.length === 0 && <li className="py-4 text-sm text-muted-foreground">No voicemail messages yet.</li>}
        </ul>
      </div>

      {canSeeRecordings && (
        <div className="surface-card space-y-3 p-5">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Disc className="size-4 text-primary" aria-hidden="true" />
            Call Recordings
          </h2>
          {recordings === null && !error && <p className="py-4 text-sm text-muted-foreground">Loading recordings…</p>}
          <ul data-testid="recording-list" className="divide-y divide-border">
            {recordings?.map((r) => (
              <li key={r.id} data-testid="recording-row" className="flex flex-wrap items-center justify-between gap-4 py-3 text-sm">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-mono font-semibold">{r.callerNumber ?? 'Unknown'}</span>
                  <span className="text-xs text-muted-foreground">→ {r.destinationNumber ?? '—'}</span>
                  <span className="text-xs text-muted-foreground">{new Date(r.createdAt).toLocaleString()}</span>
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">{r.durationSec}s</span>
                </div>
                <AudioButton path={`/recordings/${r.id}/audio`} />
              </li>
            ))}
            {recordings?.length === 0 && <li className="py-4 text-sm text-muted-foreground">No call recordings yet.</li>}
          </ul>
        </div>
      )}
    </section>
  );
}
