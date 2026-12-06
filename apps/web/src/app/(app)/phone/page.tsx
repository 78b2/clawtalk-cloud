'use client';

// `/phone` (Sprint 3 spec 21 §10 + Sprint 4 full softphone console styled after CloudTalk's white/emerald/cobalt dialer).
import { useEffect, useState } from 'react';
import {
  Activity,
  ArrowDownLeft,
  ArrowRightLeft,
  ArrowUpRight,
  Delete,
  Mic,
  MicOff,
  Pause,
  Phone,
  PhoneForwarded,
  PhoneIncoming,
  PhoneMissed,
  PhoneOff,
  Play,
  Radio,
  Users,
} from 'lucide-react';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { micStateHint } from '../../../lib/sip/mic-state';

const inputClass =
  'h-9 rounded-lg border border-input bg-background px-3 text-sm focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30';

const DIALPAD_KEYS: readonly { digit: string; letters: string; testId: string }[] = [
  { digit: '1', letters: '', testId: 'dialpad-1' },
  { digit: '2', letters: 'ABC', testId: 'dialpad-2' },
  { digit: '3', letters: 'DEF', testId: 'dialpad-3' },
  { digit: '4', letters: 'GHI', testId: 'dialpad-4' },
  { digit: '5', letters: 'JKL', testId: 'dialpad-5' },
  { digit: '6', letters: 'MNO', testId: 'dialpad-6' },
  { digit: '7', letters: 'PQRS', testId: 'dialpad-7' },
  { digit: '8', letters: 'TUV', testId: 'dialpad-8' },
  { digit: '9', letters: 'WXYZ', testId: 'dialpad-9' },
  { digit: '*', letters: '', testId: 'dialpad-star' },
  { digit: '0', letters: '+', testId: 'dialpad-0' },
  { digit: '#', letters: '', testId: 'dialpad-hash' },
];

const STATUS_BADGE: Record<string, string> = {
  ONLINE: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  BUSY: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  BREAK: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  WRAP_UP: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  OFFLINE: 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-400',
};

function formatDuration(seconds: number): string {
  const m = String(Math.floor(seconds / 60)).padStart(2, '0');
  const s = String(seconds % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export default function PhonePage() {
  const {
    snap,
    phoneUnavailable,
    realtimeConnected,
    events,
    autoAnswer,
    setAutoAnswer,
    teamPresence,
    error,
    call,
    answer,
    reject,
    hangup,
    setMuted,
    setHeld,
    sendDtmf,
    blindTransfer,
    startConsult,
    completeWarmTransfer,
    cancelConsult,
  } = useSoftphone();

  const [target, setTarget] = useState('9196');
  const [transferTarget, setTransferTarget] = useState('');
  const [rightTab, setRightTab] = useState<'team' | 'events'>('team');
  const [nowMs, setNowMs] = useState(0);

  useEffect(() => {
    if (snap.call !== 'established' || !snap.callStartedAt) return;
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [snap.call, snap.callStartedAt]);

  const elapsedSec =
    snap.call === 'established' && snap.callStartedAt
      ? Math.max(0, Math.floor((Math.max(nowMs, snap.callStartedAt) - snap.callStartedAt) / 1000))
      : 0;

  function onDialKey(digit: string) {
    if (snap.call === 'established') {
      void sendDtmf(digit);
      return;
    }
    setTarget((prev) => `${prev}${digit}`.slice(0, 16));
  }

  const inCall = snap.call === 'calling' || snap.call === 'established';
  const isEstablished = snap.call === 'established';
  const canDial = !inCall && (snap.registration === 'registered' || snap.status === 'terminated');
  const micUsable = snap.micState === 'live' || snap.micState === 'muted';
  const micHint = micStateHint(snap.micState);
  const shownError = error ?? snap.error;

  return (
    <section className="grid gap-6 lg:grid-cols-[420px_1fr]">
      {/* Left Column: CloudTalk-style Clean White Dialer Card */}
      <div className="space-y-4">
        <div className="surface-card overflow-hidden">
          {/* Status Header Pill Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3.5">
            <div className="flex items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  isEstablished
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : snap.incoming && snap.call === 'calling'
                      ? 'bg-blue-500/15 text-blue-700 dark:text-blue-300'
                      : 'bg-muted text-foreground'
                }`}
              >
                <span
                  className={`size-2 rounded-full ${
                    isEstablished ? 'bg-emerald-500 animate-pulse' : snap.registration === 'registered' ? 'bg-emerald-500' : 'bg-amber-500'
                  }`}
                />
                <span data-testid="status">{snap.status}</span>
              </span>
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                <Radio className={`size-3 ${realtimeConnected ? 'text-emerald-500' : 'text-zinc-400'}`} aria-hidden="true" />
                <span data-testid="realtime">{realtimeConnected ? 'connected' : 'disconnected'}</span>
              </span>
            </div>
            <span className="font-mono text-[11px] text-muted-foreground">{snap.sipUsername ?? 'No line'}</span>
          </div>

          {phoneUnavailable ? (
            <div data-testid="phone-unavailable" className="space-y-2 p-6 text-center text-sm text-muted-foreground">
              <PhoneOff className="mx-auto size-8 text-muted-foreground/70" aria-hidden="true" />
              <p>No extension is assigned to this account. Softphone calling is disabled.</p>
            </div>
          ) : (
            <div className="space-y-5 p-5">
              {/* Compact Technical Health Row (preserved testids) */}
              <dl className="grid grid-cols-3 gap-2 rounded-xl bg-muted/45 px-3 py-2 text-center text-[11px]">
                <div>
                  <dt className="text-muted-foreground">Transport</dt>
                  <dd data-testid="connection" className="font-mono font-semibold">
                    {snap.connection}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">SIP Reg</dt>
                  <dd data-testid="registration" className="font-mono font-semibold">
                    {snap.registration}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Mic</dt>
                  <dd data-testid="mic-state" className="font-mono font-semibold">
                    {snap.micState}
                  </dd>
                </div>
                {micHint && (
                  <p data-testid="mic-hint" className="col-span-3 pt-1 text-[11px] text-muted-foreground">
                    {micHint}
                  </p>
                )}
              </dl>

              {/* Incoming Call Card (CloudTalk Image 2 style) */}
              {snap.incoming && snap.call === 'calling' && (
                <div className="space-y-3 rounded-2xl border border-primary/25 bg-accent/60 p-4 text-center">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500 px-3 py-0.5 text-xs font-semibold text-white">
                    <PhoneIncoming className="size-3.5 animate-bounce" aria-hidden="true" />
                    Incoming call
                  </span>
                  <div>
                    <p className="font-mono text-lg font-bold text-foreground">{snap.remoteDisplayName ?? snap.remoteUri ?? 'Unknown'}</p>
                    <p className="text-xs text-muted-foreground">WebRTC HD Line</p>
                  </div>
                </div>
              )}

              {/* Active Established Call HUD */}
              {isEstablished && (
                <div className="space-y-2 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-center">
                  <div className="flex items-center justify-center gap-2">
                    <span className={`inline-block size-2 rounded-full ${snap.held ? 'bg-amber-500' : 'bg-emerald-500 animate-pulse'}`} />
                    <span className="text-sm font-semibold">{snap.remoteDisplayName ?? snap.remoteUri ?? 'Active call'}</span>
                    {snap.held && (
                      <span data-testid="hold-badge" className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                        ON HOLD
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-center gap-3 font-mono text-xs text-muted-foreground">
                    <span data-testid="call-timer" className="text-base font-bold text-foreground tabular-nums">
                      {formatDuration(elapsedSec)}
                    </span>
                    {snap.dtmfLog && (
                      <span>
                        DTMF: <strong data-testid="dtmf-log" className="text-foreground">{snap.dtmfLog}</strong>
                      </span>
                    )}
                  </div>
                </div>
              )}

              {/* Large CloudTalk-style Number Display */}
              <div className="relative flex items-center border-b border-border pb-3">
                <input
                  aria-label="Number to call"
                  data-testid="target"
                  inputMode="tel"
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                  placeholder="Ext (1002) or +1 Florida #"
                  className="w-full bg-transparent pr-8 text-center font-mono text-xl font-semibold tracking-wider text-foreground outline-none placeholder:text-sm placeholder:font-normal placeholder:text-muted-foreground"
                />
                {target && !inCall && (
                  <button
                    type="button"
                    aria-label="Backspace"
                    onClick={() => setTarget((p) => p.slice(0, -1))}
                    className="absolute right-1 rounded-full p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <Delete className="size-4" aria-hidden="true" />
                  </button>
                )}
              </div>

              {/* CloudTalk Circular 3x4 Keypad */}
              <div className="mx-auto grid max-w-68 grid-cols-3 gap-x-4 gap-y-2.5">
                {DIALPAD_KEYS.map((k) => (
                  <button
                    key={k.digit}
                    type="button"
                    data-testid={k.testId}
                    onClick={() => onDialKey(k.digit)}
                    className="mx-auto flex size-14 flex-col items-center justify-center rounded-full bg-muted/45 text-lg font-semibold text-foreground transition hover:bg-accent hover:text-accent-foreground active:scale-95"
                  >
                    <span className="leading-none">{k.digit}</span>
                    {k.letters && <span className="mt-0.5 text-[9px] font-semibold tracking-widest text-muted-foreground">{k.letters}</span>}
                  </button>
                ))}
              </div>

              {/* CloudTalk Circular Primary Call / Answer / Reject / Hangup Controls */}
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                {snap.incoming && snap.call === 'calling' ? (
                  <>
                    <Button
                      type="button"
                      variant="destructive"
                      data-testid="reject"
                      onClick={() => void reject()}
                      className="size-13 rounded-full bg-rose-500 p-0 shadow-md hover:bg-rose-600"
                      aria-label="Reject"
                    >
                      <PhoneOff className="size-5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      data-testid="answer"
                      onClick={answer}
                      className="size-13 rounded-full bg-emerald-500 p-0 text-white shadow-md hover:bg-emerald-600"
                      aria-label="Answer"
                    >
                      <Phone className="size-5" aria-hidden="true" />
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      type="button"
                      data-testid="call"
                      onClick={() => call(target.trim())}
                      disabled={!canDial}
                      className="size-13 rounded-full bg-emerald-500 p-0 text-white shadow-md hover:bg-emerald-600"
                      aria-label="Call"
                    >
                      <Phone className="size-5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      data-testid="hangup"
                      onClick={() => void hangup()}
                      disabled={!inCall}
                      className="size-13 rounded-full bg-rose-500 p-0 shadow-md hover:bg-rose-600"
                      aria-label="Hang up"
                    >
                      <PhoneOff className="size-5" aria-hidden="true" />
                    </Button>
                    {/* Keep secondary Answer/Reject in DOM cleanly disabled when idle for contract stability */}
                    <Button type="button" variant="secondary" data-testid="answer" onClick={answer} disabled className="hidden">
                      Answer
                    </Button>
                    <Button type="button" variant="outline" data-testid="reject" onClick={() => void reject()} disabled className="hidden">
                      Reject
                    </Button>
                  </>
                )}
              </div>

              {/* In-call Controls Strip */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="mute"
                    aria-pressed={snap.muted}
                    onClick={() => setMuted(!snap.muted)}
                    disabled={!micUsable}
                    className="gap-1.5 rounded-full"
                  >
                    {snap.muted ? <MicOff className="size-3.5" aria-hidden="true" /> : <Mic className="size-3.5" aria-hidden="true" />}
                    <span>{snap.muted ? 'Unmute' : 'Mute'}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={snap.held ? 'default' : 'outline'}
                    data-testid="hold"
                    aria-pressed={snap.held}
                    onClick={() => void setHeld(!snap.held)}
                    disabled={!isEstablished}
                    className="gap-1.5 rounded-full"
                  >
                    {snap.held ? <Play className="size-3.5" aria-hidden="true" /> : <Pause className="size-3.5" aria-hidden="true" />}
                    <span>{snap.held ? 'Resume' : 'Hold'}</span>
                  </Button>
                </div>
                <label className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <input type="checkbox" data-testid="auto-answer" checked={autoAnswer} onChange={(e) => setAutoAnswer(e.target.checked)} />
                  Auto-answer
                </label>
              </div>

              {/* Transfer Card */}
              <div className="space-y-2 rounded-xl bg-muted/40 p-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Transfer Call</p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    aria-label="Transfer target"
                    data-testid="transfer-target"
                    inputMode="numeric"
                    value={transferTarget}
                    onChange={(e) => setTransferTarget(e.target.value)}
                    placeholder="Ext or 9196"
                    disabled={!isEstablished}
                    className={`${inputClass} min-w-28 flex-1`}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="transfer-blind"
                    disabled={!isEstablished || !transferTarget.trim() || snap.transferState !== 'idle'}
                    onClick={() => void blindTransfer(transferTarget.trim())}
                    className="h-9 gap-1 rounded-lg"
                  >
                    <PhoneForwarded className="size-3.5" aria-hidden="true" />
                    <span>Blind</span>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="transfer-consult"
                    disabled={!isEstablished || !transferTarget.trim() || snap.transferState !== 'idle'}
                    onClick={() => void startConsult(transferTarget.trim())}
                    className="h-9 gap-1 rounded-lg"
                  >
                    <ArrowRightLeft className="size-3.5" aria-hidden="true" />
                    <span>Warm</span>
                  </Button>
                </div>
                {snap.transferState === 'consulting' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-accent p-2.5 text-xs">
                    <span>
                      Consulting <strong>{snap.consultTarget}</strong> ({snap.consultCall})
                    </span>
                    <div className="flex gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        data-testid="transfer-complete"
                        disabled={snap.consultCall !== 'established'}
                        onClick={() => void completeWarmTransfer()}
                      >
                        Complete
                      </Button>
                      <Button type="button" size="sm" variant="outline" data-testid="transfer-cancel" onClick={() => void cancelConsult()}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {shownError && (
                <p data-testid="phone-error" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {shownError}
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right Column: CloudTalk-style Tabbed Activity & Team Directory */}
      <div className="space-y-6">
        <div className="surface-card overflow-hidden">
          <div className="flex items-center gap-6 border-b border-border px-5">
            <button
              type="button"
              onClick={() => setRightTab('team')}
              className={`flex items-center gap-2 border-b-2 py-3.5 text-sm font-semibold transition ${
                rightTab === 'team' ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              <Users className="size-4" aria-hidden="true" />
              Team Directory ({teamPresence.length})
            </button>
            <button
              type="button"
              onClick={() => setRightTab('events')}
              className={`flex items-center gap-2 border-b-2 py-3.5 text-sm font-semibold transition ${
                rightTab === 'events' ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              <Activity className="size-4" aria-hidden="true" />
              Recent Activity ({events.length})
            </button>
          </div>

          <div className="p-5">
            {/* Keep both lists mounted cleanly (CSS toggle) so E2E listeners on call-events & presence-list always find them */}
            <ul data-testid="presence-list" className={rightTab === 'team' ? 'divide-y divide-border text-sm' : 'hidden'}>
              {teamPresence.length === 0 ? (
                <li className="py-6 text-center text-xs text-muted-foreground">Loading team presence…</li>
              ) : (
                teamPresence.map((member) => (
                  <li key={member.userId} className="flex items-center justify-between gap-3 py-3">
                    <button
                      type="button"
                      onClick={() => member.extension && !inCall && setTarget(member.extension)}
                      className="flex items-center gap-3 text-left transition hover:opacity-80"
                    >
                      <span className="flex size-9 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary">
                        {`${member.firstName[0] ?? ''}${member.lastName[0] ?? ''}`.toUpperCase()}
                      </span>
                      <span>
                        <span className="block font-semibold text-foreground">
                          {member.firstName} {member.lastName}
                        </span>
                        <span className="block font-mono text-xs text-muted-foreground">
                          {member.extension ? `Ext ${member.extension} · Click to dial` : member.role}
                        </span>
                      </span>
                    </button>
                    <div className="flex items-center gap-2">
                      {member.onCall && (
                        <span className="rounded-full bg-blue-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-blue-700 dark:text-blue-300">
                          In Call
                        </span>
                      )}
                      <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${STATUS_BADGE[member.status] ?? ''}`}>
                        {member.status}
                      </span>
                    </div>
                  </li>
                ))
              )}
            </ul>

            <ul data-testid="call-events" className={rightTab === 'events' ? 'max-h-[34rem] space-y-2 overflow-y-auto text-xs' : 'hidden'}>
              {events.length === 0 ? (
                <li className="py-6 text-center text-muted-foreground">No live call activity yet.</li>
              ) : (
                events.map((ev, idx) => {
                  const isMissed = ev.type === 'call.hungup' && ev.cause && ev.cause !== 'NORMAL_CLEARING';
                  const isDone = ev.type === 'call.answered' || ev.type === 'call.bridged';
                  return (
                    <li
                      key={`${ev.legId}-${ev.type}-${idx}`}
                      data-type={ev.type}
                      data-call-id={ev.callId}
                      data-leg={ev.leg}
                      className="flex items-center justify-between gap-3 rounded-xl border border-border/60 bg-muted/25 px-3 py-2.5"
                    >
                      <div className="flex items-center gap-3">
                        <span
                          className={`flex size-8 shrink-0 items-center justify-center rounded-full text-white ${
                            isMissed ? 'bg-orange-500' : isDone ? 'bg-emerald-500' : 'bg-blue-600'
                          }`}
                        >
                          {isMissed ? (
                            <PhoneMissed className="size-4" aria-hidden="true" />
                          ) : ev.leg === 'B' ? (
                            <ArrowDownLeft className="size-4" aria-hidden="true" />
                          ) : (
                            <ArrowUpRight className="size-4" aria-hidden="true" />
                          )}
                        </span>
                        <span className="font-mono">
                          {ev.type} leg={ev.leg} {ev.from ?? '-'} -&gt; {ev.to ?? '-'}
                          {ev.cause ? ` cause=${ev.cause}` : ''}
                        </span>
                      </div>
                      <time className="font-mono text-[11px] text-muted-foreground">{new Date(ev.at).toLocaleTimeString()}</time>
                    </li>
                  );
                })
              )}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
