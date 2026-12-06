'use client';

// `/flows` (Sprint 6): the call flows of the tenant. Admins create and open the visual designer.
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { FlowNodeType, UserRole, type CallFlowRecord } from '@azidtalk/shared-types';
import { GitBranch, Plus } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { describeApiError } from '../../../lib/api/errors';

export default function FlowsPage() {
  const { user } = useAuth();
  const { apiClient } = useSoftphone();
  const router = useRouter();
  const isAdmin = user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;
  /** `null` until the list answers, so "No call flows yet." is shown only for a tenant that really has none. */
  const [flows, setFlows] = useState<readonly CallFlowRecord[] | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiClient
      .listCallFlows()
      .then((list) => !cancelled && setFlows(list))
      .catch((err: unknown) => !cancelled && setError(describeApiError(err)));
    return () => {
      cancelled = true;
    };
  }, [apiClient]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const created = await apiClient.createCallFlow({
        name: name.trim(),
        flowJson: {
          entryNodeId: 'entry',
          nodes: [
            { id: 'entry', type: FlowNodeType.ENTRY, position: { x: 240, y: 40 }, data: {} },
            { id: 'bye', type: FlowNodeType.HANGUP, position: { x: 240, y: 170 }, data: { cause: 'NORMAL_CLEARING' } },
          ],
          edges: [{ id: 'e1', source: 'entry', target: 'bye', condition: 'default' }],
        },
      });
      router.push(`/flows/${created.id}`);
    } catch (err) {
      setError(describeApiError(err));
    }
  }

  return (
    <section className="space-y-6">
      <header className="surface-card flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <GitBranch className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Visual Call Flows</h1>
            <p className="text-xs text-muted-foreground">Design interactive IVR menus, business-hour routers, ring groups, and voicemail paths.</p>
          </div>
        </div>
      </header>

      {error && (
        <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}

      <ul data-testid="flow-list" className="surface-card divide-y divide-border overflow-hidden">
        {flows?.map((f) => (
          <li key={f.id} className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm transition hover:bg-muted/20">
            <div>
              <span className="font-semibold">{f.name}</span>
              <span className="ml-3 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                {f.flowJson.nodes.length} steps · v{f.publishedVersion}
              </span>
            </div>
            <Button asChild size="sm" variant="outline">
              <Link href={`/flows/${f.id}`} data-testid={`open-flow-${f.name}`}>
                {isAdmin ? 'Open Designer' : 'View'}
              </Link>
            </Button>
          </li>
        ))}
        {flows === null && !error && <li className="p-6 text-center text-sm text-muted-foreground">Loading call flows…</li>}
        {flows?.length === 0 && <li className="p-6 text-center text-sm text-muted-foreground">No call flows yet.</li>}
      </ul>

      {isAdmin && (
        <form onSubmit={(e) => void create(e)} className="surface-card flex flex-wrap items-end gap-3 p-5">
          <label className="min-w-60 flex-1 space-y-1.5 text-sm">
            <span className="block text-xs font-semibold uppercase tracking-wide text-muted-foreground">New Call Flow Name</span>
            <input
              data-testid="new-flow-name"
              required
              maxLength={120}
              placeholder="e.g. Support Main IVR"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="h-10 w-full rounded-lg border border-input bg-background px-3.5 text-sm focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30"
            />
          </label>
          <Button type="submit" size="sm" data-testid="new-flow-create" className="h-10 gap-1.5 px-4">
            <Plus className="size-4" aria-hidden="true" />
            <span>Create flow</span>
          </Button>
        </form>
      )}
    </section>
  );
}
