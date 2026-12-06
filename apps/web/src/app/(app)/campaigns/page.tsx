'use client';

// `/campaigns` (Sprint 8, tasks 8.1 and 8.9): the campaign list, the create form and the tenant-wide Do-Not-Call list.
// Supervisors read, Admins change. The caller ID is picked from the tenant's own enabled numbers and never typed.
import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import {
  CAMPAIGN_PAUSE_SECONDS,
  CAMPAIGN_VOICEMAIL_PROMPTS,
  CampaignStatus,
  UserRole,
  type CampaignRecord,
  type DidNumberRecord,
  type DncEntryRecord,
  type RingGroupRecord,
} from '@azidtalk/shared-types';
import { Ban, Megaphone } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { messageFor } from './campaign-messages';

const inputClass =
  'h-9 rounded-lg border border-input bg-background px-3 text-sm transition focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30';
const panelClass = 'surface-card space-y-4 rounded-2xl p-5';

interface Data {
  readonly campaigns: readonly CampaignRecord[];
  readonly numbers: readonly DidNumberRecord[];
  readonly groups: readonly RingGroupRecord[];
  readonly dnc: readonly DncEntryRecord[];
}

export default function CampaignsPage() {
  const { user } = useAuth();
  const { apiClient } = useSoftphone();
  const isAdmin = user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;
  const canRead = isAdmin || user.role === UserRole.SUPERVISOR;

  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  const [name, setName] = useState('');
  const [callerNumber, setCallerNumber] = useState('');
  const [voicemail, setVoicemail] = useState<string>(CAMPAIGN_VOICEMAIL_PROMPTS[0].value);
  const [pause, setPause] = useState(String(CAMPAIGN_PAUSE_SECONDS.default));
  const [ringGroupId, setRingGroupId] = useState('');
  const [dncPhone, setDncPhone] = useState('');

  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    Promise.all([apiClient.listCampaigns(), apiClient.listNumbers(), apiClient.listRingGroups(), apiClient.listTenantDnc()])
      .then(([campaigns, numbers, groups, dnc]) => {
        if (!cancelled) setData({ campaigns, numbers, groups, dnc });
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(messageFor(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, canRead, reload]);

  // Defaults follow the first usable choice, so the form is valid as soon as the lists load.
  const usableNumbers = data?.numbers.filter((n) => n.enabled) ?? [];
  const selectedNumber = callerNumber || usableNumbers[0]?.number || '';
  const selectedGroup = ringGroupId || data?.groups[0]?.id || '';

  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setError(null);
    try {
      await fn();
      setReload((n) => n + 1);
      return true;
    } catch (err) {
      setError(messageFor(err));
      return false;
    }
  };

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    const ok = await run(() =>
      apiClient.createCampaign({
        name: name.trim(),
        callerNumber: selectedNumber,
        voicemailAudio: voicemail,
        pauseSeconds: Number(pause),
        ringGroupId: selectedGroup,
      }),
    );
    if (ok) setName('');
  }

  async function onAddDnc(e: FormEvent) {
    e.preventDefault();
    const ok = await run(() => apiClient.addTenantDnc({ phone: dncPhone.trim() }));
    if (ok) setDncPhone('');
  }

  if (!canRead) {
    return <p className="text-sm text-muted-foreground">Campaigns are available to supervisors and admins.</p>;
  }

  return (
    <section className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-border bg-card p-5 shadow-xs">
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <Megaphone className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Outbound campaigns</h1>
            <p className="text-xs text-muted-foreground">
              Campaigns dial a contact list from one of your numbers. Numbers on a Do-Not-Call list are never dialed.
            </p>
          </div>
        </div>
      </header>

      {error && (
        <p role="alert" data-testid="campaigns-error" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}

      <div className={panelClass}>
        <h2 className="text-sm font-semibold">Campaigns</h2>
        <ul data-testid="campaigns-list" className="space-y-2">
          {data?.campaigns.map((c) => (
            <li key={c.id} data-testid={`campaign-${c.id}`} className="flex flex-wrap items-center gap-3 text-sm">
              <Link href={`/campaigns/${c.id}`} className="w-56 font-medium text-primary hover:underline">
                {c.name}
              </Link>
              <span data-testid="campaign-status" className="rounded bg-muted px-2 py-0.5 text-xs font-medium">
                {c.status}
              </span>
              <span className="font-mono text-muted-foreground">{c.callerNumber ?? 'no caller ID'}</span>
              <span className="text-muted-foreground">{c.ringGroupName ?? 'no ring group'}</span>
              <span className="text-muted-foreground">{c.contactCount} contacts</span>
              {isAdmin && (c.status === CampaignStatus.DRAFT || c.status === CampaignStatus.DONE) && (
                <Button type="button" size="sm" variant="outline" onClick={() => void run(() => apiClient.deleteCampaign(c.id))}>
                  Delete
                </Button>
              )}
            </li>
          ))}
        </ul>
        {data === null && !error && <p className="text-sm text-muted-foreground">Loading campaigns…</p>}
        {data?.campaigns.length === 0 && <p className="text-sm text-muted-foreground">No campaigns yet.</p>}

        {isAdmin && (
          <form onSubmit={(e) => void onCreate(e)} className="space-y-3 border-t border-border pt-3" data-testid="campaign-create">
            <div className="flex flex-wrap items-end gap-3">
              <label className="text-xs font-medium">
                <span className="mb-1 block">Name</span>
                <input data-testid="campaign-name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
              </label>
              <label className="text-xs font-medium">
                <span className="mb-1 block">Caller ID</span>
                <select data-testid="campaign-caller" value={selectedNumber} onChange={(e) => setCallerNumber(e.target.value)} className={inputClass}>
                  {usableNumbers.map((n) => (
                    <option key={n.id} value={n.number}>
                      {n.number}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs font-medium">
                <span className="mb-1 block">Ring group</span>
                <select data-testid="campaign-group" value={selectedGroup} onChange={(e) => setRingGroupId(e.target.value)} className={inputClass}>
                  {data?.groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs font-medium">
                <span className="mb-1 block">Voicemail drop</span>
                <select value={voicemail} onChange={(e) => setVoicemail(e.target.value)} className={inputClass}>
                  {CAMPAIGN_VOICEMAIL_PROMPTS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs font-medium">
                <span className="mb-1 block">Pause between calls (seconds)</span>
                <input
                  type="number"
                  min={CAMPAIGN_PAUSE_SECONDS.min}
                  max={CAMPAIGN_PAUSE_SECONDS.max}
                  required
                  value={pause}
                  onChange={(e) => setPause(e.target.value)}
                  className={inputClass}
                />
              </label>
              <Button type="submit" size="sm" data-testid="campaign-create-submit" disabled={!selectedNumber || !selectedGroup}>
                Create campaign
              </Button>
            </div>
            {usableNumbers.length === 0 && (
              <p className="text-xs text-muted-foreground">You need an enabled phone number before you can create a campaign.</p>
            )}
          </form>
        )}
      </div>

      <div className={panelClass}>
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Ban className="size-4 text-primary" aria-hidden="true" />
          Do-Not-Call list (all campaigns)
        </h2>
        <ul data-testid="dnc-list" className="space-y-2">
          {data?.dnc.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-3 text-sm">
              <span className="font-mono">{d.phone}</span>
              {isAdmin && (
                <Button type="button" size="sm" variant="outline" onClick={() => void run(() => apiClient.removeTenantDnc(d.id))}>
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
        {data === null && !error && <p className="text-sm text-muted-foreground">Loading the list…</p>}
        {data?.dnc.length === 0 && <p className="text-sm text-muted-foreground">No numbers on the list.</p>}
        {isAdmin && (
          <form onSubmit={(e) => void onAddDnc(e)} className="flex flex-wrap items-end gap-3 border-t border-border pt-3">
            <label className="text-xs font-medium">
              <span className="mb-1 block">Number (with country code)</span>
              <input
                data-testid="dnc-phone"
                required
                maxLength={40}
                value={dncPhone}
                onChange={(e) => setDncPhone(e.target.value)}
                className={inputClass}
              />
            </label>
            <Button type="submit" size="sm" variant="outline">
              Add to Do-Not-Call
            </Button>
          </form>
        )}
      </div>
    </section>
  );
}
