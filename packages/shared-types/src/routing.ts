/** Inbound call routing & call flow JSON contracts (Sprint 5 & Visual Designer Sprint 6). */

export const RingStrategy = {
  RING_ALL: 'RING_ALL',
  ROUND_ROBIN: 'ROUND_ROBIN',
  LONGEST_IDLE: 'LONGEST_IDLE',
} as const;

export type RingStrategy = (typeof RingStrategy)[keyof typeof RingStrategy];

export const FlowNodeType = {
  ENTRY: 'ENTRY',
  PLAYBACK: 'PLAYBACK',
  IVR_MENU: 'IVR_MENU',
  TIME_ROUTER: 'TIME_ROUTER',
  RING_GROUP: 'RING_GROUP',
  VOICEMAIL: 'VOICEMAIL',
  WEBHOOK: 'WEBHOOK',
  HANGUP: 'HANGUP',
} as const;

export type FlowNodeType = (typeof FlowNodeType)[keyof typeof FlowNodeType];

export interface TimeScheduleWindow {
  /** 0 = Sunday .. 6 = Saturday */
  readonly days: readonly number[];
  /** HH:MM 24h local time in timezone */
  readonly start: string;
  readonly end: string;
}

export interface PlaybackNodeData {
  readonly label?: string;
  /** Either `tone_stream://...` or `/var/lib/freeswitch/recordings/...` or uploaded prompt key. */
  readonly audioSource: string;
  readonly repeat?: number;
}

export interface IvrMenuNodeData {
  readonly label?: string;
  readonly promptAudio: string;
  readonly invalidAudio?: string;
  readonly minDigits?: number;
  readonly maxDigits?: number;
  readonly tries?: number;
  readonly timeoutMs?: number;
  readonly terminators?: string;
}

export interface TimeRouterNodeData {
  readonly label?: string;
  readonly timezone: string;
  readonly windows: readonly TimeScheduleWindow[];
  /** YYYY-MM-DD dates in the configured timezone. */
  readonly holidays: readonly string[];
}

export interface RingGroupNodeData {
  readonly label?: string;
  readonly ringGroupId: string;
  readonly timeoutSec?: number;
}

export interface VoicemailNodeData {
  readonly label?: string;
  readonly greetingAudio?: string;
  readonly recipientUserId?: string | null;
  readonly maxSeconds?: number;
}

export interface WebhookNodeData {
  readonly label?: string;
  readonly url: string;
  readonly method?: 'GET' | 'POST';
  readonly timeoutMs?: number;
}

export interface HangupNodeData {
  readonly label?: string;
  readonly cause?: string;
}

export interface EntryNodeData {
  readonly label?: string;
  readonly recordCalls?: boolean;
}

export type FlowNodeData =
  | EntryNodeData
  | PlaybackNodeData
  | IvrMenuNodeData
  | TimeRouterNodeData
  | RingGroupNodeData
  | VoicemailNodeData
  | WebhookNodeData
  | HangupNodeData;

export interface CallFlowNode {
  readonly id: string;
  readonly type: FlowNodeType;
  readonly position: { readonly x: number; readonly y: number };
  readonly data: FlowNodeData;
}

export interface CallFlowEdge {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  /** Branch handle: `'default'`, `'open'`, `'closed'`, `'holiday'`, `'timeout'`, `'no_answer'`, `'invalid'`, `'1'`, `'2'`, `'success'`, `'error'`, etc. */
  readonly condition: string;
  readonly label?: string;
}

export interface CallFlowDocument {
  readonly entryNodeId: string;
  readonly nodes: readonly CallFlowNode[];
  readonly edges: readonly CallFlowEdge[];
}

export interface CallFlowRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly publishedVersion: number;
  readonly recordCalls: boolean;
  readonly flowJson: CallFlowDocument;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateCallFlowRequest {
  readonly name: string;
  readonly description?: string;
  readonly recordCalls?: boolean;
  readonly flowJson: CallFlowDocument;
}

export interface UpdateCallFlowRequest {
  readonly name?: string;
  readonly description?: string | null;
  readonly recordCalls?: boolean;
  readonly flowJson?: CallFlowDocument;
}

export interface DidNumberRecord {
  readonly id: string;
  readonly number: string;
  readonly label: string | null;
  readonly callFlowId: string | null;
  readonly callFlowName?: string | null;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpdateDidRequest {
  readonly label?: string | null;
  readonly callFlowId?: string | null;
  readonly enabled?: boolean;
}

export interface RingGroupMemberRecord {
  readonly userId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly extension: string | null;
  readonly sipUser: string | null;
  readonly priority: number;
}

export interface RingGroupRecord {
  readonly id: string;
  readonly name: string;
  readonly strategy: RingStrategy;
  readonly ringTimeoutSec: number;
  readonly acwSeconds: number;
  /** Answer goal: the share of calls to be answered within this many seconds (Sprint 7). */
  readonly slaSeconds: number;
  readonly members: readonly RingGroupMemberRecord[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateRingGroupRequest {
  readonly name: string;
  readonly strategy: RingStrategy;
  readonly ringTimeoutSec?: number;
  readonly acwSeconds?: number;
  readonly slaSeconds?: number;
  readonly memberUserIds: readonly string[];
}

export interface UpdateRingGroupRequest {
  readonly name?: string;
  readonly strategy?: RingStrategy;
  readonly ringTimeoutSec?: number;
  readonly acwSeconds?: number;
  readonly slaSeconds?: number;
  readonly memberUserIds?: readonly string[];
}

export interface VoicemailRecord {
  readonly id: string;
  readonly callUuid: string | null;
  readonly didNumber: string;
  readonly callerNumber: string;
  readonly recipientUserId: string | null;
  readonly durationSec: number;
  readonly listened: boolean;
  readonly createdAt: string;
}

export interface CallRecordingRecord {
  readonly id: string;
  readonly callUuid: string;
  readonly callerNumber: string | null;
  readonly destinationNumber: string | null;
  readonly sizeBytes: number;
  readonly durationSec: number;
  readonly createdAt: string;
}

export interface VoicemailReceivedMessage {
  readonly voicemail: VoicemailRecord;
}

/** One saved version of a call flow (Sprint 6 task 6.7). */
export interface CallFlowVersionRecord {
  readonly version: number;
  readonly name: string;
  readonly createdAt: string;
  readonly flowJson: CallFlowDocument;
}
