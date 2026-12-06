/**
 * Call flow graph rules (Sprint 6 tasks 6.5, 6.6, 6.9). Pure functions with no dependencies, shared by the API (save
 * time) and the visual designer (live feedback), so the two can never disagree about what a valid flow is.
 *
 * The executor in apps/api reads the same `CallFlowDocument`. A flow is stored exactly as drawn: no separate compiled
 * form exists, which removes a whole class of "the picture and the executed flow differ" bugs.
 */
import { FlowNodeType, type CallFlowDocument, type CallFlowNode } from './routing.js';

/** Branch names a node type can emit at run time (the executor falls back to `default` for anything else). */
export const IVR_BRANCHES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '#', 'timeout'] as const;

/** The webhook node (task 6.8) picks exactly one of these from the HTTP outcome. It never emits `default`. */
export const WEBHOOK_BRANCHES = ['success', 'error', 'timeout'] as const;

/** How a step is named in messages to the admin. */
export const NODE_NAME: Readonly<Record<FlowNodeType, string>> = {
  ENTRY: 'Call arrives',
  PLAYBACK: 'Play audio',
  IVR_MENU: 'Menu',
  TIME_ROUTER: 'Business hours',
  RING_GROUP: 'Ring group',
  VOICEMAIL: 'Voicemail',
  HANGUP: 'Hang up',
  WEBHOOK: 'Webhook',
};

function nameOf(n: CallFlowNode): string {
  const label = typeof n.data.label === 'string' && n.data.label ? n.data.label : null;
  return label ?? NODE_NAME[n.type];
}

export function branchesFor(type: FlowNodeType): readonly string[] {
  switch (type) {
    case FlowNodeType.IVR_MENU:
      return [...IVR_BRANCHES, 'default'];
    case FlowNodeType.TIME_ROUTER:
      return ['open', 'closed', 'holiday', 'default'];
    case FlowNodeType.RING_GROUP:
      return ['timeout', 'default'];
    case FlowNodeType.WEBHOOK:
      return WEBHOOK_BRANCHES;
    case FlowNodeType.HANGUP:
      return [];
    default:
      return ['default'];
  }
}

export interface FlowIssue {
  readonly code:
    | 'no_entry'
    | 'multiple_entries'
    | 'duplicate_node'
    | 'unknown_node'
    | 'unknown_branch'
    | 'branch_from_hangup'
    | 'duplicate_branch'
    | 'orphan'
    | 'loop';
  readonly message: string;
  readonly nodeId?: string;
}

/** Returns every problem that makes the flow unsafe or impossible to run. An empty array means the flow is valid. */
export function validateFlowGraph(doc: CallFlowDocument): FlowIssue[] {
  const issues: FlowIssue[] = [];
  const byId = new Map<string, CallFlowNode>();
  for (const n of doc.nodes) {
    if (byId.has(n.id)) issues.push({ code: 'duplicate_node', nodeId: n.id, message: `Two nodes share the id ${n.id}.` });
    byId.set(n.id, n);
  }

  const entries = doc.nodes.filter((n) => n.type === FlowNodeType.ENTRY);
  if (entries.length === 0) issues.push({ code: 'no_entry', message: 'A flow needs one Entry node.' });
  if (entries.length > 1) {
    for (const e of entries.slice(1)) {
      issues.push({ code: 'multiple_entries', nodeId: e.id, message: 'A flow may have only one Entry node.' });
    }
  }

  const seenBranch = new Set<string>();
  for (const e of doc.edges) {
    const src = byId.get(e.source);
    if (!src || !byId.has(e.target)) {
      issues.push({ code: 'unknown_node', message: `A connection points at a node that does not exist (${e.id}).` });
      continue;
    }
    if (src.type === FlowNodeType.HANGUP) {
      issues.push({ code: 'branch_from_hangup', nodeId: src.id, message: 'A Hang up node ends the call and cannot have outputs.' });
      continue;
    }
    if (!branchesFor(src.type).includes(e.condition)) {
      issues.push({ code: 'unknown_branch', nodeId: src.id, message: `"${e.condition}" is not an output of this node.` });
    }
    const key = `${e.source}:${e.condition}`;
    if (seenBranch.has(key)) {
      issues.push({ code: 'duplicate_branch', nodeId: src.id, message: `Two connections leave the same output "${e.condition}".` });
    }
    seenBranch.add(key);
  }

  const entry = entries[0];
  if (!entry) return issues;

  // Reachability and loops, from the entry, over the edges the executor follows.
  const reached = new Set<string>();
  const onStack = new Set<string>();
  let loopAt: string | null = null;
  const visit = (id: string) => {
    if (reached.has(id)) return;
    reached.add(id);
    onStack.add(id);
    for (const e of doc.edges) {
      if (e.source !== id || !byId.has(e.target)) continue;
      if (onStack.has(e.target)) loopAt ??= e.target;
      else visit(e.target);
    }
    onStack.delete(id);
  };
  visit(entry.id);

  for (const n of doc.nodes) {
    if (!reached.has(n.id)) {
      issues.push({ code: 'orphan', nodeId: n.id, message: `"${nameOf(n)}" can never be reached from the entry.` });
    }
  }
  if (loopAt) {
    issues.push({ code: 'loop', nodeId: loopAt, message: 'The flow loops back on itself, so some calls would never end.' });
  }
  return issues;
}

export interface SimulationStep {
  readonly nodeId: string;
  /** The branch taken out of this node, or null when the call ends here. */
  readonly branch: string | null;
}

/**
 * Walks the flow the way the executor does, using `choose` for the branch of each node that has more than one way out
 * (a digit, a business-hours state). Stops after 32 nodes, like the executor.
 */
export function simulateFlow(
  doc: CallFlowDocument,
  choose: (node: CallFlowNode) => string,
): { steps: SimulationStep[]; endedBy: 'hangup' | 'no_exit' | 'limit' } {
  const byId = new Map(doc.nodes.map((n) => [n.id, n] as const));
  const steps: SimulationStep[] = [];
  let current: string | undefined = doc.entryNodeId;
  while (current !== undefined) {
    if (steps.length >= 32) return { steps, endedBy: 'limit' };
    const node = byId.get(current);
    if (!node) return { steps, endedBy: 'no_exit' };
    if (node.type === FlowNodeType.HANGUP) {
      steps.push({ nodeId: node.id, branch: null });
      return { steps, endedBy: 'hangup' };
    }
    const outs = doc.edges.filter((e) => e.source === node.id);
    const wanted = choose(node);
    const edge = outs.find((e) => e.condition === wanted) ?? outs.find((e) => e.condition === 'default');
    steps.push({ nodeId: node.id, branch: edge?.condition ?? null });
    current = edge?.target;
  }
  return { steps, endedBy: 'no_exit' };
}
