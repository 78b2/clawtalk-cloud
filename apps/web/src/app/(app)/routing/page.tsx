'use client';

// `/routing` (Sprint 5): phone numbers, ring groups and call flows. Supervisors read, Admins edit. Building a flow
// visually is Sprint 6; here a flow is shown as a readable outline.
import { useEffect, useState, type FormEvent } from 'react';
import {
  RingStrategy,
  UserRole,
  type AgentPresenceRecord,
  type CallFlowRecord,
  type DidNumberRecord,
  type InventoryNumber,
  type InventoryNumberType,
  type NumberPreviewResponse,
  type OwnedCarrierNumber,
  type RingGroupRecord,
} from '@azidtalk/shared-types';
import { CheckCircle2, Phone, RefreshCw, Search, ShoppingBag, Split, Trash2, Users } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { describeApiError } from '../../../lib/api/errors';

const inputClass =
  'h-9 rounded-lg border border-input bg-background px-3 text-sm focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30';
const panelClass = 'surface-card space-y-4 rounded-2xl p-5';

const FLORIDA_AREA_CODES = [
  { code: '', label: 'All Florida (FL)' },
  { code: '305', label: '305 · Miami' },
  { code: '786', label: '786 · Miami' },
  { code: '407', label: '407 · Orlando' },
  { code: '813', label: '813 · Tampa' },
  { code: '954', label: '954 · Ft. Lauderdale' },
  { code: '239', label: '239 · Naples/Bonita' },
  { code: '561', label: '561 · W. Palm Beach' },
] as const;

const STRATEGY_LABEL: Readonly<Record<RingStrategy, string>> = {
  RING_ALL: 'Ring everyone',
  ROUND_ROBIN: 'Take turns',
  LONGEST_IDLE: 'Longest idle first',
};

const NODE_LABEL: Readonly<Record<string, string>> = {
  ENTRY: 'Call arrives',
  PLAYBACK: 'Play audio',
  IVR_MENU: 'Menu',
  TIME_ROUTER: 'Business hours',
  RING_GROUP: 'Ring group',
  VOICEMAIL: 'Voicemail',
  HANGUP: 'Hang up',
};

const ERROR_TEXT: Readonly<Record<string, string>> = {
  flow_in_use: 'A phone number still uses this call flow.',
  group_in_use: 'A call flow still uses this ring group.',
  number_in_use: 'Detach this number from its call flow or campaign before releasing it.',
  number_not_available: 'This number is no longer available.',
  number_unavailable: 'Telnyx reported this number cannot be ordered right now.',
  number_taken: 'This number is already assigned to a workspace.',
  number_not_owned: 'This number is not owned on the connected Telnyx account.',
  numbers_provider_unconfigured: 'Carrier number provider is not configured on the API server.',
  provider_unavailable: 'Carrier API is temporarily unavailable.',
  confirmation_required: 'Preview the number price first to obtain a confirmation token.',
  confirmation_invalid: 'Confirmation expired or already used. Preview the number again.',
  bad_request: 'Some of the values are not valid.',
};

const message = (err: unknown): string => describeApiError(err, { codes: ERROR_TEXT });

interface Data {
  readonly numbers: readonly DidNumberRecord[];
  readonly groups: readonly RingGroupRecord[];
  readonly flows: readonly CallFlowRecord[];
  readonly people: readonly AgentPresenceRecord[];
}

function FlowOutline({ flow }: { flow: CallFlowRecord }) {
  const label = (id: string) => {
    const n = flow.flowJson.nodes.find((x) => x.id === id);
    return n ? (n.data.label ?? NODE_LABEL[n.type] ?? n.type) : id;
  };
  return (
    <ol className="space-y-1 text-sm">
      {flow.flowJson.nodes.map((n) => (
        <li key={n.id} className="rounded border border-border px-3 py-2">
          <span className="font-medium">{label(n.id)}</span>
          <span className="ml-2 text-xs text-muted-foreground">{NODE_LABEL[n.type] ?? n.type}</span>
          <span className="block text-xs text-muted-foreground">
            {flow.flowJson.edges
              .filter((e) => e.source === n.id)
              .map((e) => `${e.condition === 'default' ? 'then' : e.condition} → ${label(e.target)}`)
              .join('  ·  ')}
          </span>
        </li>
      ))}
    </ol>
  );
}

export default function RoutingPage() {
  const { user } = useAuth();
  const { apiClient } = useSoftphone();
  const isAdmin = user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;
  const canRead = isAdmin || user.role === UserRole.SUPERVISOR;

  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  const [groupName, setGroupName] = useState('');
  const [strategy, setStrategy] = useState<RingStrategy>(RingStrategy.RING_ALL);
  const [timeout, setRingTimeout] = useState('25');
  const [acw, setAcw] = useState('15');
  const [goal, setGoal] = useState('20');
  const [members, setMembers] = useState<readonly string[]>([]);

  // Number Shop (Telnyx) state
  const [shopCountry, setShopCountry] = useState('US');
  const [shopRegion, setShopRegion] = useState('FL');
  const [shopAreaCode, setShopAreaCode] = useState('');
  const [shopType, setShopType] = useState<InventoryNumberType>('LOCAL');
  const [shopResults, setShopResults] = useState<readonly InventoryNumber[]>([]);
  const [searchingShop, setSearchingShop] = useState(false);
  const [preview, setPreview] = useState<NumberPreviewResponse | null>(null);
  const [ordering, setOrdering] = useState(false);
  const [ownedCarrier, setOwnedCarrier] = useState<readonly OwnedCarrierNumber[] | null>(null);
  const [syncingOwned, setSyncingOwned] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    Promise.all([apiClient.listNumbers(), apiClient.listRingGroups(), apiClient.listCallFlows(), apiClient.listPresence()])
      .then(([numbers, groups, flows, people]) => {
        if (!cancelled) setData({ numbers, groups, flows, people });
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(message(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, canRead, reload]);

  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setError(null);
    try {
      await fn();
      setReload((n) => n + 1);
      return true;
    } catch (err) {
      setError(message(err));
      return false;
    }
  };

  async function onCreateGroup(e: FormEvent) {
    e.preventDefault();
    const ok = await run(() =>
      apiClient.createRingGroup({
        name: groupName.trim(),
        strategy,
        ringTimeoutSec: Number(timeout),
        acwSeconds: Number(acw),
        slaSeconds: Number(goal),
        memberUserIds: members,
      }),
    );
    if (ok) {
      setGroupName('');
      setMembers([]);
    }
  }

  async function onSearchShop(areaOverride?: string) {
    setError(null);
    setNotice(null);
    setPreview(null);
    setSearchingShop(true);
    try {
      const code = (areaOverride !== undefined ? areaOverride : shopAreaCode).trim();
      const rows = await apiClient.searchNumberInventory({
        countryCode: shopCountry.trim().toUpperCase() || 'US',
        ...(shopCountry === 'US' && shopRegion.trim() ? { region: shopRegion.trim().toUpperCase() } : {}),
        ...(code ? { areaCode: code } : {}),
        numberType: shopType,
        limit: 15,
      });
      setShopResults(rows);
      if (rows.length === 0) setNotice('No available numbers matched that filter. Try clearing the area code or switching Florida cities.');
    } catch (err) {
      setError(message(err));
    } finally {
      setSearchingShop(false);
    }
  }

  async function onPreviewOrder(numberE164: string) {
    setError(null);
    setNotice(null);
    try {
      setPreview(await apiClient.previewNumberOrder({ numberE164 }));
    } catch (err) {
      setError(message(err));
    }
  }

  async function onConfirmOrder() {
    if (!preview) return;
    setOrdering(true);
    setError(null);
    setNotice(null);
    try {
      const created = await apiClient.orderNumber({
        numberE164: preview.numberE164,
        confirmationToken: preview.confirmationToken,
      });
      setPreview(null);
      setShopResults((prev) => prev.filter((item) => item.numberE164 !== created.number));
      setNotice(`Purchased ${created.number} and connected to Telnyx SIP trunk. Assign a Call Flow below.`);
      setReload((n) => n + 1);
    } catch (err) {
      setError(message(err));
    } finally {
      setOrdering(false);
    }
  }

  async function onRefreshOwned() {
    setError(null);
    setNotice(null);
    setSyncingOwned(true);
    try {
      setOwnedCarrier(await apiClient.listOwnedCarrierNumbers());
    } catch (err) {
      setError(message(err));
    } finally {
      setSyncingOwned(false);
    }
  }

  async function onImportOwned(numberE164: string) {
    setError(null);
    setNotice(null);
    const ok = await run(() => apiClient.importOwnedNumber({ numberE164, label: 'Telnyx US' }));
    if (ok) {
      setNotice(`Imported ${numberE164} from Telnyx and bound inbound calls to ClawTalk Cloud.`);
      await onRefreshOwned();
    }
  }

  if (!canRead) {
    return <p className="text-sm text-muted-foreground">Call routing is available to supervisors and admins.</p>;
  }

  return (
    <section className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-border bg-card p-5 shadow-xs">
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <Split className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Call Routing & Ring Groups</h1>
            <p className="text-xs text-muted-foreground">Map inbound numbers to call flows, configure ring strategies, and inspect flow steps.</p>
          </div>
        </div>
      </header>

      {error && (
        <p role="alert" data-testid="routing-error" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p data-testid="routing-notice" className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-sm text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
          <span>{notice}</span>
        </p>
      )}

      <div className={panelClass}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Phone className="size-4 text-primary" aria-hidden="true" />
            Phone numbers
          </h2>
          <span className="rounded-full bg-accent px-2.5 py-0.5 text-[11px] font-semibold text-accent-foreground">
            Inbound Routing &amp; Outbound Caller ID
          </span>
        </div>
        <ul data-testid="numbers-list" className="space-y-2">
          {data?.numbers.map((n) => (
            <li key={n.id} data-testid={`number-${n.number}`} className="flex flex-wrap items-center gap-3 rounded-xl border border-border/70 bg-muted/20 px-3 py-2 text-sm">
              <span className="w-36 font-mono font-semibold">{n.number}</span>
              <span className="w-36 truncate text-xs text-muted-foreground">{n.label ?? 'DID Line'}</span>
              <select
                aria-label={`Call flow for ${n.number}`}
                className={inputClass}
                disabled={!isAdmin}
                value={n.callFlowId ?? ''}
                onChange={(e) => void run(() => apiClient.updateNumber(n.id, { callFlowId: e.target.value || null }))}
              >
                <option value="">Not routed</option>
                {data.flows.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
              <label className="flex items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  disabled={!isAdmin}
                  checked={n.enabled}
                  onChange={(e) => void run(() => apiClient.updateNumber(n.id, { enabled: e.target.checked }))}
                />
                Active
              </label>
              {isAdmin && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={n.callFlowId !== null}
                  title={n.callFlowId ? 'Set flow to Not routed before releasing' : 'Release number back to Telnyx'}
                  className="ml-auto gap-1 text-xs text-muted-foreground hover:text-destructive"
                  onClick={() => void run(() => apiClient.releaseNumber(n.id))}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  Release
                </Button>
              )}
            </li>
          ))}
        </ul>
        {data === null && !error && <p className="text-sm text-muted-foreground">Loading phone numbers…</p>}
        {data?.numbers.length === 0 && <p className="text-sm text-muted-foreground">No phone numbers yet. Buy or import a US/Florida number below.</p>}
      </div>

      {/* CloudTalk-style Telnyx Number Shop & Carrier Sync */}
      <div className={panelClass} data-testid="number-shop">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div className="flex items-center gap-2.5">
            <span className="flex size-8 items-center justify-center rounded-lg bg-accent text-accent-foreground">
              <ShoppingBag className="size-4" aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Add &amp; Buy US / Florida Numbers (Telnyx)</h2>
              <p className="text-xs text-muted-foreground">Search live Telnyx inventory or import numbers already purchased in your Telnyx Space.</p>
            </div>
          </div>
          {isAdmin && (
            <Button type="button" size="sm" variant="outline" data-testid="sync-owned-numbers" onClick={() => void onRefreshOwned()} disabled={syncingOwned} className="gap-1.5 rounded-lg">
              <RefreshCw className={`size-3.5 ${syncingOwned ? 'animate-spin' : ''}`} aria-hidden="true" />
              {syncingOwned ? 'Checking Telnyx…' : 'Sync Owned from Telnyx'}
            </Button>
          )}
        </div>

        {/* Florida Area Code Presets */}
        <div className="flex flex-wrap items-center gap-1.5">
          {FLORIDA_AREA_CODES.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => {
                setShopCountry('US');
                setShopRegion('FL');
                setShopAreaCode(preset.code);
                void onSearchShop(preset.code);
              }}
              className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                shopAreaCode === preset.code && shopRegion === 'FL'
                  ? 'border-primary bg-accent text-accent-foreground'
                  : 'border-border bg-muted/30 text-muted-foreground hover:bg-muted hover:text-foreground'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void onSearchShop();
          }}
          className="flex flex-wrap items-end gap-3"
        >
          <label className="text-xs font-medium">
            <span className="mb-1 block">Country</span>
            <select value={shopCountry} onChange={(e) => setShopCountry(e.target.value)} className={inputClass}>
              <option value="US">United States (+1)</option>
              <option value="CA">Canada (+1)</option>
            </select>
          </label>
          <label className="text-xs font-medium">
            <span className="mb-1 block">State / Region</span>
            <input value={shopRegion} maxLength={2} onChange={(e) => setShopRegion(e.target.value.toUpperCase())} placeholder="FL" className={`${inputClass} w-20 uppercase`} />
          </label>
          <label className="text-xs font-medium">
            <span className="mb-1 block">Area Code (optional)</span>
            <input value={shopAreaCode} maxLength={6} onChange={(e) => setShopAreaCode(e.target.value)} placeholder="305, 407…" className={`${inputClass} w-28 font-mono`} />
          </label>
          <label className="text-xs font-medium">
            <span className="mb-1 block">Type</span>
            <select value={shopType} onChange={(e) => setShopType(e.target.value as InventoryNumberType)} className={inputClass}>
              <option value="LOCAL">Local ($0.50/mo)</option>
              <option value="TOLL_FREE">Toll-Free ($0.80/mo)</option>
            </select>
          </label>
          <Button type="submit" size="sm" data-testid="search-inventory-btn" disabled={searchingShop} className="gap-1.5 rounded-lg">
            <Search className="size-3.5" aria-hidden="true" />
            {searchingShop ? 'Searching…' : 'Search Live Numbers'}
          </Button>
        </form>

        {preview && (
          <div data-testid="number-order-confirm" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/40 bg-accent/60 p-4">
            <div className="space-y-0.5 text-sm">
              <p className="font-semibold">
                Confirm purchase: <span className="font-mono text-primary">{preview.numberE164}</span>
              </p>
              <p className="text-xs text-muted-foreground">
                Monthly: ${preview.monthlyPrice.amount} {preview.monthlyPrice.currency} · Setup: ${preview.setupPrice.amount} {preview.setupPrice.currency} · Automatically links to Telnyx SIP trunk
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setPreview(null)}>
                Cancel
              </Button>
              <Button type="button" size="sm" data-testid="confirm-order-btn" disabled={ordering} onClick={() => void onConfirmOrder()}>
                {ordering ? 'Purchasing…' : 'Confirm & Buy Number'}
              </Button>
            </div>
          </div>
        )}

        {shopResults.length > 0 && (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table data-testid="shop-results-table" className="w-full text-left text-sm">
              <thead className="border-b border-border bg-muted/30 text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="px-4 py-2.5">Number</th>
                  <th className="px-4 py-2.5">Locality</th>
                  <th className="px-4 py-2.5">Type</th>
                  <th className="px-4 py-2.5">Price</th>
                  <th className="px-4 py-2.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {shopResults.map((item) => (
                  <tr key={item.numberE164} className="hover:bg-muted/25">
                    <td className="px-4 py-2 font-mono font-semibold text-primary">{item.numberE164}</td>
                    <td className="px-4 py-2 text-xs text-muted-foreground">{item.locality ?? item.countryCode}</td>
                    <td className="px-4 py-2 text-xs">{item.numberType}</td>
                    <td className="px-4 py-2 font-mono text-xs">${item.monthlyPrice.amount}/mo</td>
                    <td className="px-4 py-2 text-right">
                      {isAdmin ? (
                        <Button type="button" size="sm" variant="outline" className="rounded-lg" onClick={() => void onPreviewOrder(item.numberE164)}>
                          Preview &amp; Buy
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">Admin required</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {ownedCarrier !== null && (
          <div data-testid="owned-sync" className="space-y-2 rounded-xl border border-border bg-muted/20 p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Numbers Owned on Your Telnyx Account ({ownedCarrier.length})
            </p>
            {ownedCarrier.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No purchased numbers on Telnyx yet. Once you buy a Florida number in Telnyx or above, click Refresh to sync it here.
              </p>
            ) : (
              <ul className="space-y-2">
                {ownedCarrier.map((o) => (
                  <li key={o.numberE164} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
                    <span className="font-mono font-semibold">{o.numberE164}</span>
                    {o.status === 'ASSIGNED_HERE' ? (
                      <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                        Connected to Workspace
                      </span>
                    ) : (
                      <Button type="button" size="sm" onClick={() => void onImportOwned(o.numberE164)}>
                        Import &amp; Connect
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className={panelClass}>
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Users className="size-4 text-primary" aria-hidden="true" />
          Ring groups
        </h2>
        <ul data-testid="groups-list" className="space-y-2">
          {data?.groups.map((g) => (
            <li key={g.id} className="flex flex-wrap items-center gap-3 text-sm">
              <span className="w-40 font-medium">{g.name}</span>
              <span className="text-muted-foreground">{STRATEGY_LABEL[g.strategy]}</span>
              <span className="text-muted-foreground">
                rings {g.ringTimeoutSec}s · wrap-up {g.acwSeconds}s · goal {g.slaSeconds}s
              </span>
              <span className="text-muted-foreground">
                {g.members.map((m) => `${m.firstName} ${m.lastName}`).join(', ') || 'no members'}
              </span>
              {isAdmin && (
                <Button type="button" size="sm" variant="outline" onClick={() => void run(() => apiClient.deleteRingGroup(g.id))}>
                  Delete
                </Button>
              )}
            </li>
          ))}
        </ul>

        {data === null && !error && <p className="text-sm text-muted-foreground">Loading ring groups…</p>}
        {data !== null && data.groups.length === 0 && <p className="text-sm text-muted-foreground">No ring groups yet. Create one below.</p>}
        {isAdmin && (
          <form onSubmit={(e) => void onCreateGroup(e)} className="space-y-3 border-t border-border pt-3">
            <div className="flex flex-wrap items-end gap-3">
              <label className="text-xs font-medium">
                <span className="mb-1 block">Name</span>
                <input
                  data-testid="group-name"
                  required
                  maxLength={120}
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  className={inputClass}
                />
              </label>
              <label className="text-xs font-medium">
                <span className="mb-1 block">How it rings</span>
                <select value={strategy} onChange={(e) => setStrategy(e.target.value as RingStrategy)} className={inputClass}>
                  {Object.values(RingStrategy).map((s) => (
                    <option key={s} value={s}>
                      {STRATEGY_LABEL[s]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs font-medium">
                <span className="mb-1 block">Ring for (seconds)</span>
                <input type="number" min={5} max={300} required value={timeout} onChange={(e) => setRingTimeout(e.target.value)} className={inputClass} />
              </label>
              <label className="text-xs font-medium">
                <span className="mb-1 block">Answer goal (seconds)</span>
                <input type="number" min={5} max={300} required value={goal} onChange={(e) => setGoal(e.target.value)} className={inputClass} />
              </label>
              <label className="text-xs font-medium">
                <span className="mb-1 block">Wrap-up (seconds)</span>
                <input type="number" min={0} max={600} required value={acw} onChange={(e) => setAcw(e.target.value)} className={inputClass} />
              </label>
            </div>
            <fieldset className="flex flex-wrap gap-3 text-sm">
              <legend className="mb-1 text-xs font-medium">Members</legend>
              {data?.people
                .filter((p) => p.extension)
                .map((p) => (
                  <label key={p.userId} className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={members.includes(p.userId)}
                      onChange={(e) =>
                        setMembers((prev) => (e.target.checked ? [...prev, p.userId] : prev.filter((id) => id !== p.userId)))
                      }
                    />
                    {p.firstName} {p.lastName} ({p.extension})
                  </label>
                ))}
            </fieldset>
            <Button type="submit" size="sm" data-testid="group-create" disabled={members.length === 0}>
              Create ring group
            </Button>
          </form>
        )}
      </div>

      <div className={panelClass}>
        <h2 className="text-sm font-semibold">Call flows</h2>
        {data?.flows.map((f) => (
          <div key={f.id} data-testid="flow-card" className="space-y-2">
            <div className="flex flex-wrap items-center gap-4 text-sm">
              <span className="font-medium">{f.name}</span>
              <span className="text-xs text-muted-foreground">version {f.publishedVersion}</span>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  disabled={!isAdmin}
                  checked={f.recordCalls}
                  onChange={(e) => void run(() => apiClient.updateCallFlow(f.id, { recordCalls: e.target.checked }))}
                />
                Record calls
              </label>
            </div>
            <FlowOutline flow={f} />
          </div>
        ))}
        {data === null && !error && <p className="text-sm text-muted-foreground">Loading call flows…</p>}
        {data?.flows.length === 0 && <p className="text-sm text-muted-foreground">No call flows yet.</p>}
      </div>
    </section>
  );
}
