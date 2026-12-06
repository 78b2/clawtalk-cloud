'use client';

import { useEffect, useState } from 'react';
import { AUDIT_ACTIONS, UserRole, type AuditAction, type AuditEventRecord } from '@azidtalk/shared-types';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { describeApiError } from '../../../lib/api/errors';

const PAGE_SIZE = 50;
const panelClass = 'surface-card space-y-4 rounded-2xl p-5';
const selectClass =
  'h-9 rounded-lg border border-input bg-background px-3 text-sm focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30';

const ERROR_TEXT: Readonly<Record<string, string>> = {
  bad_request: 'The filter is not valid. Reset it and try again.',
};

const message = (err: unknown): string => describeApiError(err, { codes: ERROR_TEXT });

/** The first eight characters of an id: enough to tell rows apart, without printing a whole identifier. */
const short = (id: string | null): string => (id === null ? '-' : id.slice(0, 8));

const details = (counts: Record<string, number>): string => {
  const parts = Object.entries(counts).map(([k, v]) => `${k}: ${v}`);
  return parts.length === 0 ? '-' : parts.join(', ');
};

/**
 * The audit trail (spec 39, Sprint 12). Admins only: the API refuses everyone else, and this page says so instead of
 * showing an empty table. Newest first, 50 rows at a time, optionally filtered by one action.
 */
export default function AuditPage() {
  const { user } = useAuth();
  const { apiClient } = useSoftphone();
  const isAdmin = user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;

  /** `null` until the first page answers, so the page never reads "no events" while it is still loading. */
  const [items, setItems] = useState<readonly AuditEventRecord[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [action, setAction] = useState<AuditAction | ''>('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    apiClient
      .listAuditEvents({ limit: PAGE_SIZE, ...(action ? { action } : {}) })
      .then((page) => {
        if (cancelled) return;
        setItems(page.items);
        setNextCursor(page.nextCursor);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(message(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, isAdmin, action]);

  async function loadMore(): Promise<void> {
    if (nextCursor === null) return;
    setBusy(true);
    try {
      const page = await apiClient.listAuditEvents({ cursor: nextCursor, limit: PAGE_SIZE, ...(action ? { action } : {}) });
      setItems((prev) => [...(prev ?? []), ...page.items]);
      setNextCursor(page.nextCursor);
      setError(null);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  if (!isAdmin) {
    return (
      <section className={panelClass}>
        <h1 className="text-lg font-semibold">Audit trail</h1>
        <p role="status" data-testid="audit-forbidden" className="text-sm text-muted-foreground">
          The audit trail is available to Admins.
        </p>
      </section>
    );
  }

  return (
    <section className={panelClass} data-testid="audit-page">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Audit trail</h1>
          <p className="text-sm text-muted-foreground">Who changed what, newest first. Ids only: no numbers, names or message text.</p>
        </div>
        <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
          Action
          <select
            aria-label="Filter by action"
            className={selectClass}
            value={action}
            onChange={(e) => {
              setItems(null);
              setNextCursor(null);
              setAction(e.target.value as AuditAction | '');
            }}
          >
            <option value="">All actions</option>
            {AUDIT_ACTIONS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
      </header>

      {error !== null && (
        <p role="alert" data-testid="audit-error" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}

      {items === null && error === null && <p role="status" className="text-sm text-muted-foreground">Loading the audit trail…</p>}

      {items !== null && items.length === 0 && (
        <p role="status" data-testid="audit-empty" className="text-sm text-muted-foreground">
          No audit events yet.
        </p>
      )}

      {items !== null && items.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm" data-testid="audit-table">
            <thead className="text-xs uppercase text-muted-foreground">
              <tr>
                <th className="py-2 pr-4 font-medium">When</th>
                <th className="py-2 pr-4 font-medium">Action</th>
                <th className="py-2 pr-4 font-medium">Actor</th>
                <th className="py-2 pr-4 font-medium">Target</th>
                <th className="py-2 pr-4 font-medium">Details</th>
                <th className="py-2 pr-4 font-medium">Request</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.id} className="border-t border-border">
                  <td className="py-2 pr-4 whitespace-nowrap">{new Date(row.createdAt).toLocaleString()}</td>
                  <td className="py-2 pr-4 font-mono text-xs">{row.action}</td>
                  <td className="py-2 pr-4 font-mono text-xs">{short(row.actorUserId)}</td>
                  <td className="py-2 pr-4 font-mono text-xs">
                    {row.targetType} {short(row.targetId)}
                  </td>
                  <td className="py-2 pr-4">{details(row.counts)}</td>
                  <td className="py-2 pr-4 font-mono text-xs">{row.requestId ?? '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {nextCursor !== null && (
        <div>
          <Button type="button" variant="outline" disabled={busy} onClick={() => void loadMore()}>
            {busy ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      )}
    </section>
  );
}
