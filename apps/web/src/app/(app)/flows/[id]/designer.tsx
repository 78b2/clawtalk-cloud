'use client';

// Visual call flow designer (Sprint 6 tasks 6.1-6.6, 6.9). The canvas is only a view of the stored document: it saves
// `CallFlowDocument` as-is, validated by the same rules the API enforces (`@azidtalk/shared-types`).
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  FlowNodeType,
  RingStrategy,
  branchesFor,
  simulateFlow,
  validateFlowGraph,
  type CallFlowDocument,
  type CallFlowRecord,
  type CallFlowVersionRecord,
  type FlowIssue,
  type RingGroupRecord,
} from '@azidtalk/shared-types';
import Link from 'next/link';
import { useSoftphone } from '../../../../components/softphone/softphone-context';
import { Button } from '../../../../components/ui/button';
import { ApiClientError } from '../../../../lib/api/client';
import { describeApiError } from '../../../../lib/api/errors';

/** Audio the executor may play (the closed alphabet in flow-validation.ts). Free text is never accepted. */
const PROMPTS = [
  { value: 'tone_stream://%(400,200,440)', label: 'Beep' },
  { value: 'tone_stream://%(400,200,660)', label: 'Chime' },
  { value: 'tone_stream://%(800,200,440);loops=2', label: 'Double tone' },
  { value: 'local_stream://moh', label: 'Hold music' },
] as const;

/** Same list as ESL_HANGUP_CAUSES in the API; the API enforces it again on save. */
const HANGUP_CAUSES = [
  'NORMAL_CLEARING',
  'USER_BUSY',
  'NO_ANSWER',
  'NO_USER_RESPONSE',
  'ALLOTTED_TIMEOUT',
  'ORIGINATOR_CANCEL',
  'CALL_REJECTED',
  'MANAGE_REQUEST',
  'NORMAL_TEMPORARY_FAILURE',
  'UNALLOCATED_NUMBER',
] as const;

const KIND_LABEL: Readonly<Record<FlowNodeType, string>> = {
  ENTRY: 'Call arrives',
  PLAYBACK: 'Play audio',
  IVR_MENU: 'Menu',
  TIME_ROUTER: 'Business hours',
  RING_GROUP: 'Ring group',
  VOICEMAIL: 'Voicemail',
  HANGUP: 'Hang up',
  WEBHOOK: 'Webhook',
};

const PALETTE: readonly FlowNodeType[] = [
  FlowNodeType.PLAYBACK,
  FlowNodeType.IVR_MENU,
  FlowNodeType.TIME_ROUTER,
  FlowNodeType.RING_GROUP,
  FlowNodeType.VOICEMAIL,
  FlowNodeType.WEBHOOK,
  FlowNodeType.HANGUP,
];

const DEFAULT_CFG: Readonly<Record<string, Record<string, unknown>>> = {
  ENTRY: {},
  PLAYBACK: { audioSource: PROMPTS[0].value, repeat: 1 },
  IVR_MENU: { promptAudio: PROMPTS[0].value, tries: 2, timeoutMs: 5000 },
  TIME_ROUTER: { timezone: 'Asia/Amman', windows: [{ days: [0, 1, 2, 3, 4], start: '09:00', end: '17:00' }], holidays: [] },
  RING_GROUP: { ringGroupId: '', timeoutSec: 25 },
  VOICEMAIL: { maxSeconds: 60 },
  WEBHOOK: { url: '', timeoutMs: 1500 },
  HANGUP: { cause: 'NORMAL_CLEARING' },
};

type Cfg = Record<string, unknown>;
interface RfData extends Record<string, unknown> {
  kind: FlowNodeType;
  cfg: Cfg;
  visited: boolean;
}
type RfNode = Node<RfData, 'flow'>;
type RfEdge = Edge<{ condition: string }>;

const newId = (prefix: string) => `${prefix}_${Math.random().toString(36).slice(2, 9)}`;

function labelOf(n: { kind: FlowNodeType; cfg: Cfg }): string {
  return typeof n.cfg.label === 'string' && n.cfg.label ? n.cfg.label : KIND_LABEL[n.kind];
}

function FlowNodeView({ data, selected }: NodeProps<RfNode>) {
  const kind = data.kind;
  return (
    <div
      data-testid={`node-${kind}`}
      className={`min-w-44 rounded-lg border bg-card px-3 py-2 text-sm shadow-sm ${selected ? 'border-primary ring-2 ring-ring' : 'border-border'} ${
        data.visited ? 'bg-primary/10' : ''
      }`}
    >
      {kind !== FlowNodeType.ENTRY && <Handle type="target" position={Position.Top} />}
      <p className="text-xs uppercase tracking-wide text-muted-foreground">{KIND_LABEL[kind]}</p>
      <p className="font-medium">{labelOf(data)}</p>
      {kind !== FlowNodeType.HANGUP && <Handle type="source" position={Position.Bottom} />}
    </div>
  );
}

const nodeTypes = { flow: FlowNodeView };

function toDocument(nodes: RfNode[], edges: RfEdge[], entryId: string): CallFlowDocument {
  return {
    entryNodeId: entryId,
    nodes: nodes.map((n) => ({
      id: n.id,
      type: n.data.kind,
      position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
      data: { ...n.data.cfg },
    })),
    edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target, condition: e.data?.condition ?? 'default' })),
  };
}

function fromDocument(doc: CallFlowDocument): { nodes: RfNode[]; edges: RfEdge[] } {
  return {
    nodes: doc.nodes.map((n) => ({
      id: n.id,
      type: 'flow' as const,
      position: n.position,
      deletable: n.type !== FlowNodeType.ENTRY,
      data: { kind: n.type, cfg: { ...(n.data as Cfg) }, visited: false },
    })),
    edges: doc.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      label: e.condition,
      data: { condition: e.condition },
      type: 'smoothstep',
    })),
  };
}

const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** The branch a simulated caller takes when nothing was chosen for a node. */
function defaultChoice(kind: FlowNodeType): string {
  if (kind === FlowNodeType.IVR_MENU) return '1';
  if (kind === FlowNodeType.TIME_ROUTER) return 'open';
  if (kind === FlowNodeType.RING_GROUP) return 'timeout';
  if (kind === FlowNodeType.WEBHOOK) return 'success';
  return 'default';
}

export function Designer({ flowId }: { flowId: string }) {
  return (
    <ReactFlowProvider>
      <DesignerBody flowId={flowId} />
    </ReactFlowProvider>
  );
}

function DesignerBody({ flowId }: { flowId: string }) {
  const { apiClient } = useSoftphone();
  const rf = useReactFlow();
  const [record, setRecord] = useState<CallFlowRecord | null>(null);
  /** True once the list has answered without this flow in it, so the page says so instead of "Loading…". */
  const [missing, setMissing] = useState(false);
  const [name, setName] = useState('');
  const [groups, setGroups] = useState<readonly RingGroupRecord[]>([]);
  const [versions, setVersions] = useState<readonly CallFlowVersionRecord[]>([]);
  const [nodes, setNodes, onNodesChange] = useNodesState<RfNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<RfEdge>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [simulating, setSimulating] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [serverIssues, setServerIssues] = useState<readonly FlowIssue[]>([]);

  const entryId = useMemo(() => nodes.find((n) => n.data.kind === FlowNodeType.ENTRY)?.id ?? '', [nodes]);
  const doc = useMemo(() => toDocument(nodes, edges, entryId), [nodes, edges, entryId]);
  const issues = useMemo(() => validateFlowGraph(doc), [doc]);
  const labelById = useMemo(() => new Map(nodes.map((n) => [n.id, labelOf(n.data)] as const)), [nodes]);

  const fetchAll = useCallback(
    () => Promise.all([apiClient.listCallFlows(), apiClient.listRingGroups(), apiClient.listCallFlowVersions(flowId)]),
    [apiClient, flowId],
  );

  const apply = useCallback(
    ([flows, gs, vs]: [readonly CallFlowRecord[], readonly RingGroupRecord[], readonly CallFlowVersionRecord[]]) => {
      const rec = flows.find((f) => f.id === flowId) ?? null;
      setGroups(gs);
      setVersions(vs);
      setRecord(rec);
      setMissing(rec === null);
      if (rec) {
        const g = fromDocument(rec.flowJson);
        setNodes(g.nodes);
        setEdges(g.edges);
        setName(rec.name);
        setDirty(false);
      }
    },
    [flowId, setEdges, setNodes],
  );

  /** Reloads after a save or a restore. */
  const load = useCallback(() => {
    fetchAll()
      .then(apply)
      .catch((err: unknown) => setError(describeApiError(err)));
  }, [apply, fetchAll]);

  useEffect(() => {
    let cancelled = false;
    fetchAll()
      .then((data) => {
        if (!cancelled) apply(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(describeApiError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apply, fetchAll]);

  const selectedNode = nodes.find((n) => n.id === selected) ?? null;
  const selectedConn = edges.find((e) => e.id === selectedEdge) ?? null;

  function patchNode(id: string, patch: Cfg) {
    setDirty(true);
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, cfg: { ...n.data.cfg, ...patch } } } : n)));
  }

  function addNode(kind: FlowNodeType) {
    const id = newId(kind.toLowerCase());
    const y = nodes.reduce((max, n) => Math.max(max, n.position.y), 0) + 130;
    setDirty(true);
    setNodes((ns) => [
      ...ns,
      {
        id,
        type: 'flow',
        position: { x: 120, y },
        data: { kind, cfg: { ...(DEFAULT_CFG[kind] ?? {}) }, visited: false },
      },
    ]);
    setSelected(id);
    // Bring the new step into view, wherever it was placed.
    window.setTimeout(() => void rf.fitView({ padding: 0.2, duration: 200 }), 50);
  }

  /** New connections take the first output of the source that is still free, so a drawn line is always a valid branch. */
  function onConnect(c: Connection) {
    const src = nodes.find((n) => n.id === c.source);
    if (!src || !c.target || c.target === c.source) return;
    const used = new Set(edges.filter((e) => e.source === src.id).map((e) => e.data?.condition));
    // Prefer the catch-all, then the timeout, so a new line never leaves a caller with nowhere to go.
    const order = ['default', 'timeout', ...branchesFor(src.data.kind)];
    const free = order.find((b) => branchesFor(src.data.kind).includes(b) && !used.has(b));
    if (free === undefined) {
      setError(`"${labelOf(src.data)}" has no free output left. Remove a connection first.`);
      return;
    }
    setError(null);
    setDirty(true);
    setEdges((es) =>
      addEdge<RfEdge>(
        { id: newId('e'), source: src.id, target: c.target, label: free, data: { condition: free }, type: 'smoothstep' },
        es,
      ),
    );
  }

  function setEdgeCondition(id: string, condition: string) {
    setDirty(true);
    setEdges((es) => es.map((e) => (e.id === id ? { ...e, label: condition, data: { condition } } : e)));
  }

  async function save() {
    if (!record) return;
    setError(null);
    setMessage(null);
    try {
      const saved = await apiClient.updateCallFlow(record.id, { name: name.trim() || record.name, flowJson: doc });
      setMessage(`Saved as version ${saved.publishedVersion}.`);
      setServerIssues([]);
      load();
    } catch (err) {
      // The server lists the reasons in `issues`; they are shown in the Checks panel next to the canvas.
      const issues = err instanceof ApiClientError ? err.issues : undefined;
      if (Array.isArray(issues)) setServerIssues(issues as FlowIssue[]);
      setError(describeApiError(err, { codes: { invalid_flow: 'This flow cannot be saved yet. Fix the checks below, then save again.' } }));
    }
  }

  async function restore(version: number) {
    setError(null);
    try {
      await apiClient.restoreCallFlowVersion(flowId, version);
      setMessage(`Restored version ${version} as a new version.`);
      load();
    } catch (err) {
      setError(describeApiError(err));
    }
  }

  const sim = useMemo(() => {
    if (!simulating) return null;
    return simulateFlow(doc, (node) => choices[node.id] ?? defaultChoice(node.type));
  }, [simulating, doc, choices]);

  // Highlight the path a simulated caller takes.
  const visitedIds = useMemo(() => new Set(sim?.steps.map((s) => s.nodeId) ?? []), [sim]);
  const displayNodes = useMemo(
    () => nodes.map((n) => (n.data.visited === visitedIds.has(n.id) ? n : { ...n, data: { ...n.data, visited: visitedIds.has(n.id) } })),
    [nodes, visitedIds],
  );

  if (!record) {
    return (
      <section className="space-y-4">
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : missing ? (
          <p className="text-sm text-muted-foreground">This call flow was not found. It may have been deleted.</p>
        ) : (
          <p className="text-sm text-muted-foreground">Loading the flow…</p>
        )}
        <Link href="/flows" className="text-sm text-primary hover:underline">
          Back to call flows
        </Link>
      </section>
    );
  }

  const saveBlocked = issues.length > 0;

  return (
    <section className="space-y-4">
      <Link href="/flows" className="text-xs text-primary hover:underline">
        All call flows
      </Link>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <input
            aria-label="Flow name"
            data-testid="flow-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setDirty(true);
            }}
            maxLength={120}
            className="h-9 rounded-md border border-input bg-transparent px-3 text-lg font-semibold focus:outline-none focus:ring-2 focus:ring-ring"
          />
          <span className="text-xs text-muted-foreground">version {record.publishedVersion}{dirty ? ' · unsaved changes' : ''}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant={simulating ? 'default' : 'outline'} size="sm" onClick={() => setSimulating((v) => !v)}>
            {simulating ? 'Stop simulation' : 'Simulate a call'}
          </Button>
          <Button type="button" size="sm" data-testid="flow-save" disabled={saveBlocked || !dirty} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </header>

      {error && (
        <p role="alert" data-testid="designer-error" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {message && (
        <p data-testid="designer-message" className="text-sm text-emerald-600 dark:text-emerald-400">
          {message}
        </p>
      )}

      <div className="grid gap-4 xl:grid-cols-[11rem_minmax(0,1fr)_17rem]">
        {/* Palette */}
        <aside className="space-y-2 rounded-lg border border-border bg-card p-3">
          <h2 className="text-sm font-semibold">Add a step</h2>
          {PALETTE.map((kind) => (
            <Button
              key={kind}
              type="button"
              variant="outline"
              size="sm"
              className="w-full justify-start"
              data-testid={`palette-${kind}`}
              onClick={() => addNode(kind)}
            >
              {KIND_LABEL[kind]}
            </Button>
          ))}
          <p className="pt-2 text-xs text-muted-foreground">Drag from a step&apos;s bottom dot to another step&apos;s top dot to connect them. Select a line to choose its branch.</p>
        </aside>

        {/* Canvas */}
        <div className="h-[26rem] min-w-0 overflow-hidden rounded-lg border border-border bg-background" data-testid="canvas">
          <ReactFlow<RfNode, RfEdge>
            nodes={displayNodes}
            edges={edges.map((e) => ({ ...e, style: sim && sim.steps.some((s) => s.nodeId === e.source && s.branch === e.data?.condition) ? { strokeWidth: 3 } : undefined }))}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeDragStop={() => setDirty(true)}
            onNodesDelete={() => setDirty(true)}
            onEdgesDelete={() => setDirty(true)}
            onConnect={onConnect}
            onNodeClick={(_, n) => {
              setSelected(n.id);
              setSelectedEdge(null);
            }}
            onEdgeClick={(_, e) => {
              setSelectedEdge(e.id);
              setSelected(null);
            }}
            onPaneClick={() => {
              setSelected(null);
              setSelectedEdge(null);
            }}
            fitView
            deleteKeyCode={['Backspace', 'Delete']}
            proOptions={{ hideAttribution: true }}
          >
            <Background />
            <Controls />
            <MiniMap pannable zoomable style={{ width: 120, height: 80 }} />
          </ReactFlow>
        </div>

        {/* Inspector */}
        <aside className="space-y-4 rounded-lg border border-border bg-card p-3 text-sm">
          {selectedNode && <NodeForm node={selectedNode} groups={groups} onChange={(patch) => patchNode(selectedNode.id, patch)} />}
          {selectedConn && (
            <div className="space-y-2" data-testid="edge-form">
              <h2 className="font-semibold">Branch</h2>
              <p className="text-xs text-muted-foreground">
                From {labelById.get(selectedConn.source)} to {labelById.get(selectedConn.target)}
              </p>
              <select
                aria-label="Branch"
                value={selectedConn.data?.condition ?? 'default'}
                onChange={(e) => setEdgeCondition(selectedConn.id, e.target.value)}
                className="h-9 w-full rounded-md border border-input bg-transparent px-2"
              >
                {branchesFor(nodes.find((n) => n.id === selectedConn.source)?.data.kind ?? FlowNodeType.PLAYBACK).map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
              <Button type="button" size="sm" variant="destructive" onClick={() => setEdges((es) => es.filter((e) => e.id !== selectedConn.id))}>
                Remove connection
              </Button>
            </div>
          )}
          {!selectedNode && !selectedConn && <p className="text-muted-foreground">Select a step or a line to edit it.</p>}
        </aside>
      </div>

      {/* Checks and simulation */}
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-2 rounded-lg border border-border bg-card p-4" data-testid="flow-checks">
          <h2 className="text-sm font-semibold">Checks</h2>
          {issues.length === 0 && serverIssues.length === 0 ? (
            <p className="text-sm text-emerald-600 dark:text-emerald-400">This flow is valid and can be saved.</p>
          ) : (
            <ul className="space-y-1 text-sm text-destructive">
              {[...issues, ...serverIssues.filter((s) => !issues.some((i) => i.message === s.message))].map((i, idx) => (
                <li key={`${i.code}-${idx}`} data-testid="flow-issue">
                  {i.message}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-2 rounded-lg border border-border bg-card p-4" data-testid="simulator">
          <h2 className="text-sm font-semibold">Simulation</h2>
          {!simulating && <p className="text-sm text-muted-foreground">Choose what a caller does at each menu, and see the path the call takes.</p>}
          {simulating && (
            <>
              {doc.nodes
                .filter((n) => (["IVR_MENU", "TIME_ROUTER", "RING_GROUP", "WEBHOOK"] as string[]).includes(n.type))
                .map((n) => (
                  <label key={n.id} className="flex items-center justify-between gap-2 text-sm">
                    <span>{labelOf({ kind: n.type, cfg: n.data as Cfg })}</span>
                    <select
                      aria-label={`Caller choice at ${labelOf({ kind: n.type, cfg: n.data as Cfg })}`}
                      value={choices[n.id] ?? defaultChoice(n.type)}
                      onChange={(e) => setChoices((c) => ({ ...c, [n.id]: e.target.value }))}
                      className="h-8 rounded-md border border-input bg-transparent px-2"
                    >
                      {branchesFor(n.type)
                        .filter((b) => b !== 'default')
                        .map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                    </select>
                  </label>
                ))}
              <ol data-testid="sim-path" className="list-decimal space-y-1 pl-5 text-sm">
                {sim?.steps.map((s, idx) => (
                  <li key={`${s.nodeId}-${idx}`}>
                    {labelById.get(s.nodeId)}
                    {s.branch ? ` → ${s.branch}` : ''}
                  </li>
                ))}
              </ol>
              <p className="text-xs text-muted-foreground">
                {sim?.endedBy === 'hangup' && 'The call ends with a hang up.'}
                {sim?.endedBy === 'no_exit' && 'The call ends here: nothing is connected to this step.'}
                {sim?.endedBy === 'limit' && 'The call would never end: the flow has a loop.'}
              </p>
            </>
          )}
        </div>
      </div>

      {/* Versions */}
      <div className="space-y-2 rounded-lg border border-border bg-card p-4">
        <h2 className="text-sm font-semibold">Version history</h2>
        <ul className="divide-y divide-border text-sm" data-testid="version-list">
          {versions.map((v) => (
            <li key={v.version} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span>
                Version {v.version} · {new Date(v.createdAt).toLocaleString()} · {v.flowJson.nodes.length} steps
              </span>
              {v.version !== record.publishedVersion && (
                <Button type="button" size="sm" variant="outline" onClick={() => void restore(v.version)}>
                  Restore
                </Button>
              )}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function NodeForm({ node, groups, onChange }: { node: RfNode; groups: readonly RingGroupRecord[]; onChange: (patch: Cfg) => void }) {
  const kind = node.data.kind;
  const cfg = node.data.cfg;
  const input = 'h-9 w-full rounded-md border border-input bg-transparent px-2';
  const windows = (cfg.windows as Array<{ days: number[]; start: string; end: string }> | undefined) ?? [];
  const win = windows[0] ?? { days: [], start: '09:00', end: '17:00' };
  /** One weekly window, edited in place; the executor reads the same shape. */
  const setWindow = (patch: Partial<{ days: number[]; start: string; end: string }>) => onChange({ windows: [{ ...win, ...patch }] });
  const days = win.days;
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  return (
    <div className="space-y-3" data-testid="node-form">
      <h2 className="font-semibold">{KIND_LABEL[kind]}</h2>
      {kind !== FlowNodeType.ENTRY && (
        <label className="block space-y-1">
          <span className="text-xs font-medium">Name</span>
          <input value={str(cfg.label)} maxLength={120} onChange={(e) => onChange({ label: e.target.value })} className={input} />
        </label>
      )}

      {kind === FlowNodeType.PLAYBACK && (
        <label className="block space-y-1">
          <span className="text-xs font-medium">Audio</span>
          <select value={str(cfg.audioSource)} onChange={(e) => onChange({ audioSource: e.target.value })} className={input}>
            {PROMPTS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
      )}

      {kind === FlowNodeType.IVR_MENU && (
        <>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Prompt</span>
            <select value={str(cfg.promptAudio)} onChange={(e) => onChange({ promptAudio: e.target.value })} className={input}>
              {PROMPTS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Tries</span>
            <input type="number" min={1} max={5} value={num(cfg.tries, 2)} onChange={(e) => onChange({ tries: Number(e.target.value) })} className={input} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Wait for a key (ms)</span>
            <input
              type="number"
              min={1000}
              max={30000}
              step={500}
              value={num(cfg.timeoutMs, 5000)}
              onChange={(e) => onChange({ timeoutMs: Number(e.target.value) })}
              className={input}
            />
          </label>
        </>
      )}

      {kind === FlowNodeType.TIME_ROUTER && (
        <>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Time zone</span>
            <input value={str(cfg.timezone)} onChange={(e) => onChange({ timezone: e.target.value })} className={input} />
          </label>
          <fieldset className="space-y-1">
            <legend className="text-xs font-medium">Open on</legend>
            <div className="flex flex-wrap gap-2">
              {names.map((nm, idx) => (
                <label key={nm} className="flex items-center gap-1 text-xs">
                  <input
                    type="checkbox"
                    checked={days.includes(idx)}
                    onChange={(e) => setWindow({ days: e.target.checked ? [...days, idx].sort() : days.filter((d) => d !== idx) })}
                  />
                  {nm}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-xs font-medium">From</span>
              <input aria-label="Opens" type="time" value={win.start} onChange={(e) => setWindow({ start: e.target.value })} className={input} />
            </label>
            <label className="space-y-1">
              <span className="text-xs font-medium">To</span>
              <input aria-label="Closes" type="time" value={win.end} onChange={(e) => setWindow({ end: e.target.value })} className={input} />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Closed on these dates (YYYY-MM-DD, comma separated)</span>
            <input
              value={((cfg.holidays as string[] | undefined) ?? []).join(', ')}
              onChange={(e) =>
                onChange({
                  holidays: e.target.value
                    .split(',')
                    .map((d) => d.trim())
                    .filter((d) => d.length > 0),
                })
              }
              className={input}
            />
          </label>
        </>
      )}

      {kind === FlowNodeType.RING_GROUP && (
        <>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Team</span>
            <select value={str(cfg.ringGroupId)} onChange={(e) => onChange({ ringGroupId: e.target.value })} className={input}>
              <option value="">Choose a team…</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name} ({RING_LABEL[g.strategy]})
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Ring for (seconds)</span>
            <input type="number" min={5} max={300} value={num(cfg.timeoutSec, 25)} onChange={(e) => onChange({ timeoutSec: Number(e.target.value) })} className={input} />
          </label>
        </>
      )}

      {kind === FlowNodeType.VOICEMAIL && (
        <label className="block space-y-1">
          <span className="text-xs font-medium">Longest message (seconds)</span>
          <input type="number" min={5} max={300} value={num(cfg.maxSeconds, 60)} onChange={(e) => onChange({ maxSeconds: Number(e.target.value) })} className={input} />
        </label>
      )}

      {kind === FlowNodeType.WEBHOOK && (
        <>
          <label className="block space-y-1">
            <span className="text-xs font-medium">HTTPS address</span>
            <input
              aria-label="Webhook address"
              type="url"
              maxLength={2048}
              placeholder="https://crm.example.com/lookup"
              value={str(cfg.url)}
              onChange={(e) => onChange({ url: e.target.value })}
              className={input}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Wait at most (ms)</span>
            <input
              type="number"
              min={500}
              max={3000}
              step={100}
              value={num(cfg.timeoutMs, 1500)}
              onChange={(e) => onChange({ timeoutMs: Number(e.target.value) })}
              className={input}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            The call waits for the answer. Connect the Success, Error and Timeout lines. The host must be on the webhook allow-list (Automations page), and the
            request sends only the call ID and the account code.
          </p>
        </>
      )}

      {kind === FlowNodeType.HANGUP && (
        <label className="block space-y-1">
          <span className="text-xs font-medium">Reason</span>
          <select value={str(cfg.cause, 'NORMAL_CLEARING')} onChange={(e) => onChange({ cause: e.target.value })} className={input}>
            {HANGUP_CAUSES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
      )}

      {kind === FlowNodeType.ENTRY && <p className="text-xs text-muted-foreground">Every call starts here. A DID is connected to this flow in Call Routing.</p>}
    </div>
  );
}

const RING_LABEL: Readonly<Record<RingStrategy, string>> = {
  RING_ALL: 'everyone',
  ROUND_ROBIN: 'take turns',
  LONGEST_IDLE: 'longest idle',
};
