// Sprint 6 (6.5, 6.6, 6.9): the graph rules the designer and the API share.
import { describe, expect, it } from 'vitest';
import { FlowNodeType, simulateFlow, validateFlowGraph, type CallFlowDocument, type CallFlowNode } from '@azidtalk/shared-types';

const n = (id: string, type: FlowNodeType, data: object = {}): CallFlowNode => ({ id, type, position: { x: 0, y: 0 }, data });
const e = (source: string, condition: string, target: string) => ({ id: `${source}-${condition}-${target}`, source, target, condition });
const doc = (nodes: CallFlowNode[], edges: ReturnType<typeof e>[], entryNodeId = 'entry'): CallFlowDocument => ({ entryNodeId, nodes, edges });
const codes = (d: CallFlowDocument) => validateFlowGraph(d).map((i) => i.code);

const menuFlow = doc(
  [
    n('entry', FlowNodeType.ENTRY),
    n('menu', FlowNodeType.IVR_MENU),
    n('sales', FlowNodeType.RING_GROUP),
    n('vm', FlowNodeType.VOICEMAIL),
    n('bye', FlowNodeType.HANGUP),
  ],
  [e('entry', 'default', 'menu'), e('menu', '1', 'sales'), e('menu', 'timeout', 'vm'), e('menu', 'default', 'bye'), e('sales', 'timeout', 'vm')],
);

describe('validateFlowGraph', () => {
  it('accepts a sound flow', () => {
    expect(validateFlowGraph(menuFlow)).toEqual([]);
  });

  it('needs exactly one entry node', () => {
    expect(codes(doc([n('vm', FlowNodeType.VOICEMAIL)], [], 'vm'))).toContain('no_entry');
    expect(codes(doc([n('entry', FlowNodeType.ENTRY), n('entry2', FlowNodeType.ENTRY)], []))).toContain('multiple_entries');
  });

  it('reports nodes that can never be reached', () => {
    const d = doc([n('entry', FlowNodeType.ENTRY), n('vm', FlowNodeType.VOICEMAIL), n('lost', FlowNodeType.PLAYBACK)], [e('entry', 'default', 'vm')]);
    expect(validateFlowGraph(d)).toEqual([expect.objectContaining({ code: 'orphan', nodeId: 'lost' })]);
  });

  it('refuses loops reachable from the entry, which would keep a call forever', () => {
    const loop = doc(
      [n('entry', FlowNodeType.ENTRY), n('a', FlowNodeType.PLAYBACK), n('b', FlowNodeType.PLAYBACK)],
      [e('entry', 'default', 'a'), e('a', 'default', 'b'), e('b', 'default', 'a')],
    );
    expect(codes(loop)).toContain('loop');
  });

  it('refuses branches the node cannot emit, and any output from a hang up', () => {
    const wrongBranch = doc([n('entry', FlowNodeType.ENTRY), n('vm', FlowNodeType.VOICEMAIL)], [e('entry', 'open', 'vm')]);
    expect(codes(wrongBranch)).toContain('unknown_branch');
    const afterHangup = doc(
      [n('entry', FlowNodeType.ENTRY), n('bye', FlowNodeType.HANGUP), n('vm', FlowNodeType.VOICEMAIL)],
      [e('entry', 'default', 'bye'), e('bye', 'default', 'vm')],
    );
    expect(codes(afterHangup)).toContain('branch_from_hangup');
  });

  it('refuses two outputs on one branch and connections to missing nodes', () => {
    const d = doc(
      [n('entry', FlowNodeType.ENTRY), n('menu', FlowNodeType.IVR_MENU), n('vm', FlowNodeType.VOICEMAIL)],
      [e('entry', 'default', 'menu'), e('menu', '1', 'vm'), e('menu', '1', 'entry'), e('menu', '2', 'ghost')],
    );
    expect(codes(d)).toEqual(expect.arrayContaining(['duplicate_branch', 'unknown_node']));
  });
});

describe('simulateFlow', () => {
  it('follows the digit the caller presses, and falls back to the default output', () => {
    const press1 = (node: CallFlowNode) => (node.type === FlowNodeType.IVR_MENU ? '1' : node.type === FlowNodeType.RING_GROUP ? 'timeout' : 'default');
    expect(simulateFlow(menuFlow, press1)).toEqual({
      steps: [
        { nodeId: 'entry', branch: 'default' },
        { nodeId: 'menu', branch: '1' },
        { nodeId: 'sales', branch: 'timeout' },
        { nodeId: 'vm', branch: null },
      ],
      endedBy: 'no_exit',
    });
  });

  it('ends at a hang up, and reports no exit for a node with nothing connected', () => {
    expect(simulateFlow(menuFlow, () => 'default').endedBy).toBe('hangup');
    const bye = doc([n('entry', FlowNodeType.ENTRY), n('h', FlowNodeType.HANGUP)], [e('entry', 'default', 'h')]);
    expect(simulateFlow(bye, () => 'default')).toEqual({
      steps: [
        { nodeId: 'entry', branch: 'default' },
        { nodeId: 'h', branch: null },
      ],
      endedBy: 'hangup',
    });
  });

  it('stops after 32 nodes, like the executor, so a loop cannot hang the simulator', () => {
    const loop = doc([n('entry', FlowNodeType.ENTRY), n('a', FlowNodeType.PLAYBACK)], [e('entry', 'default', 'a'), e('a', 'default', 'a')]);
    expect(simulateFlow(loop, () => 'default').endedBy).toBe('limit');
  });
});
