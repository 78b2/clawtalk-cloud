'use client';

// Interactive part of `/dev/call`. Nothing touches the network until a button is clicked: credentials and
// sip.js are loaded lazily on Register.
import { useEffect, useRef, useState } from 'react';

import { Button } from '../../../components/ui/button';
import { installDevHandle, type DevHandle } from '../../../lib/sip/dev-handle';
import { micStateHint } from '../../../lib/sip/mic-state';
import type { PhoneSnapshot, Softphone } from '../../../lib/sip/softphone';

// A value import of softphone.ts would pull sip.js into the first render; keep it lazy (spec 20 §9).
const INITIAL: PhoneSnapshot = {
  status: 'idle',
  connection: 'disconnected',
  registration: 'unregistered',
  call: 'none',
  incoming: false,
  muted: false,
  held: false,
  remoteUri: null,
  remoteDisplayName: null,
  callStartedAt: null,
  transferState: 'idle',
  consultTarget: null,
  consultCall: 'none',
  dtmfLog: '',
  micState: 'live',
  registrations: 0,
  registerStatusCodes: [],
  sipUsername: null,
  invitesReceived: 0,
};

const inputClass = 'h-9 rounded-md border bg-transparent px-3 text-sm';

export function DevCallClient({ defaultApi }: { defaultApi: string }) {
  const [tenant, setTenant] = useState('devtest');
  const [extension, setExtension] = useState('1001');
  const [target, setTarget] = useState('1002');
  const [autoAnswer, setAutoAnswer] = useState(false);
  const [snap, setSnap] = useState<PhoneSnapshot>(INITIAL);
  const [error, setError] = useState<string>();

  const audioRef = useRef<HTMLAudioElement>(null);
  const phoneRef = useRef<Softphone | null>(null);
  const autoAnswerRef = useRef(autoAnswer);
  useEffect(() => {
    autoAnswerRef.current = autoAnswer;
  }, [autoAnswer]);

  // window.__azidPhone: the E2E observation point (spec 20 §15). This page only exists with dev tools on.
  const devRef = useRef<DevHandle | null>(null);
  useEffect(() => {
    const dev = installDevHandle(() => phoneRef.current);
    devRef.current = dev;
    return () => {
      void phoneRef.current?.dispose();
      phoneRef.current = null;
      dev.remove();
      devRef.current = null;
    };
  }, []);

  function publish(s: PhoneSnapshot) {
    devRef.current?.sync(s);
    setSnap(s);
  }

  async function onRegister() {
    setError(undefined);
    const params = new URLSearchParams(window.location.search);
    const api = params.get('api') ?? defaultApi;
    const expiresParam = Number(params.get('expires'));
    const expires = Number.isInteger(expiresParam) && expiresParam > 0 ? expiresParam : undefined;
    try {
      const [{ Softphone: Phone }, { fetchDevCredentials }] = await Promise.all([
        import('../../../lib/sip/softphone'),
        import('../../../lib/sip/credentials'),
      ]);
      const creds = await fetchDevCredentials(api, tenant.trim(), extension.trim());
      await phoneRef.current?.dispose();
      const audio = audioRef.current;
      if (!audio) throw new Error('remote audio element missing');
      const phone = new Phone({ remoteAudio: audio, onChange: publish, autoAnswer: () => autoAnswerRef.current });
      phoneRef.current = phone;
      await phone.register(creds, expires);
    } catch (err) {
      setError((err as Error).message);
      publish({ ...(phoneRef.current?.snapshot ?? INITIAL), status: 'failed', registration: 'failed' });
    }
  }

  function onCall(to: string) {
    setError(undefined);
    try {
      if (!phoneRef.current) throw new Error('Register first');
      phoneRef.current.call(to);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const shownError = error ?? snap.error;

  return (
    <main className="mx-auto flex max-w-xl flex-col gap-4 p-6">
      <h1 className="text-xl font-semibold">Dev softphone</h1>
      <p className="text-muted-foreground text-sm">Development only. Credentials are short-lived and come from the API.</p>

      <div className="grid grid-cols-[8rem_1fr] items-center gap-2">
        <label htmlFor="dev-tenant">Tenant</label>
        <select id="dev-tenant" data-testid="tenant" className={inputClass} value={tenant} onChange={(e) => setTenant(e.target.value)}>
          <option value="devtest">devtest</option>
          <option value="devother">devother</option>
        </select>

        <label htmlFor="dev-extension">Extension</label>
        <input
          id="dev-extension"
          data-testid="extension"
          className={inputClass}
          inputMode="numeric"
          pattern="[0-9]{3,6}"
          value={extension}
          onChange={(e) => setExtension(e.target.value)}
        />

        <label htmlFor="dev-target">Dial target</label>
        <input
          id="dev-target"
          data-testid="target"
          className={inputClass}
          inputMode="numeric"
          pattern="[0-9]{3,6}"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        />

        <label htmlFor="dev-auto-answer">Auto-answer</label>
        <input
          id="dev-auto-answer"
          data-testid="auto-answer"
          type="checkbox"
          className="size-4"
          checked={autoAnswer}
          onChange={(e) => setAutoAnswer(e.target.checked)}
        />
      </div>

      <div className="flex flex-wrap gap-2">
        <Button data-testid="register" onClick={() => void onRegister()}>
          Register
        </Button>
        <Button data-testid="call-9196" variant="outline" onClick={() => onCall('9196')}>
          Call 9196
        </Button>
        <Button data-testid="call-9197" variant="outline" onClick={() => onCall('9197')}>
          Call 9197
        </Button>
        <Button data-testid="call-extension" variant="outline" onClick={() => onCall(target.trim())}>
          Call extension
        </Button>
        {snap.incoming && snap.call === 'calling' ? (
          <Button data-testid="answer" onClick={() => phoneRef.current?.answer()}>
            Answer
          </Button>
        ) : null}
        <Button data-testid="hangup" variant="destructive" onClick={() => void phoneRef.current?.hangup()}>
          Hang up
        </Button>
        <Button
          data-testid="mute"
          variant="secondary"
          aria-pressed={snap.muted}
          onClick={() => phoneRef.current?.setMuted(!snap.muted)}
        >
          Mute mic
        </Button>
      </div>

      <dl className="grid grid-cols-[8rem_1fr] gap-1 text-sm">
        <dt>Status</dt>
        <dd data-testid="status" className="font-mono">
          {snap.status}
        </dd>
        <dt>Connection</dt>
        <dd data-testid="connection" className="font-mono">
          {snap.connection}
        </dd>
        <dt>Registration</dt>
        <dd className="font-mono">{snap.registration}</dd>
        <dt>Mic</dt>
        <dd>
          <span data-testid="mic-state" className="font-mono">
            {snap.micState}
          </span>
          {micStateHint(snap.micState) ? <p className="text-muted-foreground text-xs">{micStateHint(snap.micState)}</p> : null}
        </dd>
      </dl>

      {shownError ? (
        <p role="alert" data-testid="error" className="text-destructive text-sm">
          {shownError}
        </p>
      ) : null}

      <audio ref={audioRef} data-testid="remote-audio" autoPlay />
    </main>
  );
}
