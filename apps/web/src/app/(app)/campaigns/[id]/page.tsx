'use client';

// `/campaigns/[id]` (Sprint 8): one campaign. Admins change its status, upload a contact list with a column mapping and
// see the per-row result (task 8.2), and keep the campaign's Do-Not-Call list (task 8.9). Supervisors read.
import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  CONTACT_IMPORT_MAX_BYTES,
  CONTACT_IMPORT_MAX_ROWS,
  CampaignStatus,
  UserRole,
  type CampaignRecord,
  type ContactImportMapping,
  type ContactImportResult,
  type DncEntryRecord,
} from '@azidtalk/shared-types';
import { useAuth } from '../../../../components/auth/auth-gate';
import { useSoftphone } from '../../../../components/softphone/softphone-context';
import { Button } from '../../../../components/ui/button';
import { REASON_TEXT, messageFor } from '../campaign-messages';

const inputClass =
  'h-9 rounded-lg border border-input bg-background px-3 text-sm focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30';
const panelClass = 'space-y-4 rounded-2xl border border-border bg-card p-5 shadow-xs';

/** The next status an Admin can move to from here (the server checks the same rules). */
const NEXT_STATUSES: Readonly<Record<CampaignStatus, readonly CampaignStatus[]>> = {
  DRAFT: [CampaignStatus.RUNNING, CampaignStatus.DONE],
  RUNNING: [CampaignStatus.PAUSED, CampaignStatus.DONE],
  PAUSED: [CampaignStatus.RUNNING, CampaignStatus.DONE],
  DONE: [],
};

const ACTION_LABEL: Readonly<Record<CampaignStatus, string>> = {
  DRAFT: 'Draft',
  RUNNING: 'Start',
  PAUSED: 'Pause',
  DONE: 'Finish',
};

export default function CampaignDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { user } = useAuth();
  const { apiClient } = useSoftphone();
  const isAdmin = user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;

  const [campaign, setCampaign] = useState<CampaignRecord | null>(null);
  const [dnc, setDnc] = useState<readonly DncEntryRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState<ContactImportResult | null>(null);
  const [uploading, setUploading] = useState(false);

  const [file, setFile] = useState<File | null>(null);
  const [phoneColumn, setPhoneColumn] = useState('phone');
  const [firstColumn, setFirstColumn] = useState('first');
  const [lastColumn, setLastColumn] = useState('last');
  const [customJson, setCustomJson] = useState('{}');
  const [dncPhone, setDncPhone] = useState('');

  useEffect(() => {
    let cancelled = false;
    Promise.all([apiClient.getCampaign(id), apiClient.listCampaignDnc(id)])
      .then(([c, entries]) => {
        if (!cancelled) {
          setCampaign(c);
          setDnc(entries);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(messageFor(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, id, reload]);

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

  async function onUpload(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setResult(null);
    if (!file) return setError('Choose a CSV file first.');
    if (file.size > CONTACT_IMPORT_MAX_BYTES) return setError(messageFor(new Error('payload_too_large')));

    let custom: Record<string, string>;
    try {
      const parsed: unknown = JSON.parse(customJson || '{}');
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
      custom = parsed as Record<string, string>;
    } catch {
      return setError('Custom fields must be a JSON object such as {"budget": "Budget"}.');
    }
    const mapping: ContactImportMapping = {
      phone: phoneColumn.trim(),
      ...(firstColumn.trim() ? { firstName: firstColumn.trim() } : {}),
      ...(lastColumn.trim() ? { lastName: lastColumn.trim() } : {}),
      ...(Object.keys(custom).length > 0 ? { custom } : {}),
    };

    setUploading(true);
    try {
      setResult(await apiClient.importCampaignContacts(id, await file.text(), mapping));
      setReload((n) => n + 1);
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setUploading(false);
    }
  }

  async function onAddDnc(e: FormEvent) {
    e.preventDefault();
    const ok = await run(() => apiClient.addCampaignDnc(id, { phone: dncPhone.trim() }));
    if (ok) setDncPhone('');
  }

  if (!campaign) {
    return (
      <section className="space-y-4">
        {error ? (
          <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
            {error}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">Loading campaign…</p>
        )}
        <Link href="/campaigns" className="text-sm text-primary hover:underline">
          Back to campaigns
        </Link>
      </section>
    );
  }

  const locked = campaign.status === CampaignStatus.DONE;

  return (
    <section className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-border bg-card p-5 shadow-xs">
        <div>
          <Link href="/campaigns" className="text-xs text-primary hover:underline">
            Back to campaigns
          </Link>
          <h1 className="mt-1 text-xl font-semibold tracking-tight">{campaign.name}</h1>
          <p className="text-xs text-muted-foreground">
            <span data-testid="campaign-detail-status" className="font-medium text-foreground">
              {campaign.status}
            </span>{' '}
            · caller ID <span className="font-mono">{campaign.callerNumber ?? 'none'}</span> · {campaign.ringGroupName ?? 'no ring group'} · pause{' '}
            {campaign.pauseSeconds}s · {campaign.contactCount} contacts
          </p>
        </div>
        {isAdmin && (
          <div className="flex flex-wrap gap-2">
            {NEXT_STATUSES[campaign.status].map((next) => (
              <Button key={next} type="button" size="sm" variant="outline" onClick={() => void run(() => apiClient.updateCampaign(id, { status: next }))}>
                {ACTION_LABEL[next]}
              </Button>
            ))}
          </div>
        )}
      </header>

      {error && (
        <p role="alert" data-testid="campaign-detail-error" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}

      {isAdmin && !locked && (
        <form onSubmit={(e) => void onUpload(e)} className={panelClass} data-testid="contacts-upload">
          <h2 className="text-sm font-semibold">Upload a contact list</h2>
          <p className="text-xs text-muted-foreground">
            A CSV file with a header row, up to {CONTACT_IMPORT_MAX_ROWS.toLocaleString()} rows and 2 MB. Map each field to the header name
            in your file. Numbers need a country code. Excel files are not supported yet: save them as CSV first.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs font-medium">
              <span className="mb-1 block">CSV file</span>
              <input
                type="file"
                accept=".csv,text/csv"
                data-testid="contacts-file"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                className="text-sm"
              />
            </label>
            <label className="text-xs font-medium">
              <span className="mb-1 block">Phone column</span>
              <input required value={phoneColumn} onChange={(e) => setPhoneColumn(e.target.value)} className={inputClass} />
            </label>
            <label className="text-xs font-medium">
              <span className="mb-1 block">First name column</span>
              <input value={firstColumn} onChange={(e) => setFirstColumn(e.target.value)} className={inputClass} />
            </label>
            <label className="text-xs font-medium">
              <span className="mb-1 block">Last name column</span>
              <input value={lastColumn} onChange={(e) => setLastColumn(e.target.value)} className={inputClass} />
            </label>
            <label className="text-xs font-medium">
              <span className="mb-1 block">Custom fields (JSON: field to column)</span>
              <input value={customJson} onChange={(e) => setCustomJson(e.target.value)} className={`${inputClass} w-72 font-mono`} />
            </label>
            <Button type="submit" size="sm" data-testid="contacts-upload-submit" disabled={uploading}>
              {uploading ? 'Uploading…' : 'Upload'}
            </Button>
          </div>
        </form>
      )}

      {result && (
        <div className={panelClass} data-testid="contacts-result">
          <h2 className="text-sm font-semibold">Upload result</h2>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
            <dt className="text-muted-foreground">Rows in file</dt>
            <dd data-testid="result-total">{result.total}</dd>
            <dt className="text-muted-foreground">Added</dt>
            <dd data-testid="result-accepted">{result.accepted}</dd>
            <dt className="text-muted-foreground">Already in campaign</dt>
            <dd>{result.alreadyInCampaign}</dd>
            <dt className="text-muted-foreground">Rejected</dt>
            <dd data-testid="result-rejected">{result.rejected}</dd>
            <dt className="text-muted-foreground">On a Do-Not-Call list</dt>
            <dd>{result.dncSuppressed}</dd>
            <dt className="text-muted-foreground">Repeated in file</dt>
            <dd>{result.duplicatesInList}</dd>
          </dl>
          {result.errors.length > 0 && (
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground">
                  <th className="py-1 font-medium">Row</th>
                  <th className="py-1 font-medium">Reason</th>
                </tr>
              </thead>
              <tbody>
                {result.errors.map((e) => (
                  <tr key={`${e.row}-${e.reason}`} className="border-t border-border">
                    <td className="py-1 font-mono">{e.row}</td>
                    <td className="py-1">{REASON_TEXT[e.reason] ?? e.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {result.errorsTruncated && <p className="text-xs text-muted-foreground">Only the first 1 000 rejected rows are listed.</p>}
        </div>
      )}

      <div className={panelClass}>
        <h2 className="text-sm font-semibold">Do-Not-Call for this campaign</h2>
        <p className="text-xs text-muted-foreground">These numbers are never dialed in this campaign. Tenant-wide numbers are listed on the campaigns page.</p>
        <ul data-testid="campaign-dnc-list" className="space-y-2">
          {dnc.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-3 text-sm">
              <span className="font-mono">{d.phone}</span>
              {isAdmin && (
                <Button type="button" size="sm" variant="outline" onClick={() => void run(() => apiClient.removeCampaignDnc(id, d.id))}>
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
        {dnc.length === 0 && <p className="text-sm text-muted-foreground">No numbers on this list.</p>}
        {isAdmin && (
          <form onSubmit={(e) => void onAddDnc(e)} className="flex flex-wrap items-end gap-3 border-t border-border pt-3">
            <label className="text-xs font-medium">
              <span className="mb-1 block">Number (with country code)</span>
              <input required maxLength={40} value={dncPhone} onChange={(e) => setDncPhone(e.target.value)} className={inputClass} />
            </label>
            <Button type="submit" size="sm" variant="outline">
              Add to campaign list
            </Button>
          </form>
        )}
      </div>
    </section>
  );
}
