// Typed authenticated Bearer API client for Sprint 4+ endpoints (no cookies / no credentials: 'include').
import type {
  AgentPresenceMessage,
  AgentPresenceRecord,
  AgentStatus,
  CampaignAnalytics,
  CallFlowRecord,
  DispositionRecord,
  RecordDispositionRequest,
  CallFlowVersionRecord,
  CreateCallFlowRequest,
  WallboardMetrics,
  CallRecordingRecord,
  CdrListResponse,
  CreateRingGroupRequest,
  DidNumberRecord,
  InventoryNumber,
  InviteUserRequest,
  InviteUserResponse,
  ConversationRecord,
  ConversationStatus,
  MessageRecord,
  PatchConversationRequest,
  SendMessageRequest,
  NumberImportRequest,
  NumberOrderRequest,
  NumberPreviewRequest,
  NumberPreviewResponse,
  NumberSearchParams,
  OwnedCarrierNumber,
  RingGroupRecord,
  SupervisorInterventionMode,
  SupervisorInterventionResponse,
  TenantUserRecord,
  UpdateCallFlowRequest,
  UpdateDidRequest,
  UpdateUserRequest,
  VoicemailRecord,
} from '@azidtalk/shared-types';
import type { BillingBalanceResponse, BillingUsageResponse, InvoiceRecord } from '@azidtalk/shared-types';
import type {
  AddDncRequest,
  CampaignRecord,
  ContactImportMapping,
  ContactImportResult,
  CreateCampaignRequest,
  DncEntryRecord,
  UpdateCampaignRequest,
} from '@azidtalk/shared-types';
import type { DialerStatusRecord, VoicemailDropResponse } from '@azidtalk/shared-types';
import type {
  AutomationRuleRecord,
  AutomationTaskRecord,
  CreateAutomationRuleRequest,
  UpdateAutomationRuleRequest,
  UpdateWebhookHostsRequest,
  WebhookHostsRecord,
} from '@azidtalk/shared-types';
import type { AuthSessionStore } from '../auth/session';
import type {
  AgentReportResponse,
  AuditAction,
  AuditEventPage,
  PeakHoursReportResponse,
  ReportGranularity,
  VolumeReportResponse,
} from '@azidtalk/shared-types';

/** The workspace plan and usage (GET /billing/subscription). Limits are null when the plan has none. */
export interface SubscriptionSummary {
  planId: 'starter' | 'business' | 'enterprise' | null;
  status: 'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'CANCELED' | null;
  maxSeats: number | null;
  maxNumbers: number | null;
  seatsUsed: number;
  numbersUsed: number;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
}

/** Messaging channel readiness: which server settings are still missing. Names only, never values. */
export interface MessagingChannelStatus {
  whatsapp: { provider: 'disabled' | 'meta'; configured: boolean; missing: string[] };
}

export class ApiClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    /** Why a call flow was refused (`invalid_flow`): the server's own codes and messages. */
    readonly issues: unknown = undefined,
  ) {
    super(message);
  }
}

export class ApiClient {
  private readonly baseUrl: string;

  constructor(
    apiUrl: string,
    private readonly store: AuthSessionStore,
  ) {
    this.baseUrl = apiUrl.replace(/\/+$/, '');
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.store.getAccessToken();
    if (!token) throw new ApiClientError('Not authenticated', 401, 'unauthorized');

    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if (res.status === 204) return undefined as T;
    const text = await res.text();
    const json = text ? (JSON.parse(text) as { error?: string; issues?: unknown }) : null;
    if (!res.ok) {
      throw new ApiClientError(json?.error ?? `HTTP ${res.status}`, res.status, json?.error ?? null, json?.issues);
    }
    return json as T;
  }

  listPresence(): Promise<AgentPresenceRecord[]> {
    return this.request('GET', '/agents/presence');
  }

  setMyStatus(status: AgentStatus): Promise<AgentPresenceMessage> {
    return this.request('PUT', '/agents/me/status', { status });
  }

  completeAcw(): Promise<AgentPresenceMessage> {
    return this.request('PUT', '/agents/me/acw/complete');
  }

  listNumbers(): Promise<DidNumberRecord[]> {
    return this.request('GET', '/numbers');
  }

  updateNumber(id: string, payload: UpdateDidRequest): Promise<DidNumberRecord> {
    return this.request('PATCH', `/numbers/${encodeURIComponent(id)}`, payload);
  }

  /** Number shop (Sprint 9): carrier inventory search. Supervisors and above. */
  searchNumberInventory(params: NumberSearchParams): Promise<InventoryNumber[]> {
    const qs = new URLSearchParams({ countryCode: params.countryCode });
    if (params.areaCode) qs.set('areaCode', params.areaCode);
    if (params.prefix) qs.set('prefix', params.prefix);
    if (params.region) qs.set('region', params.region);
    if (params.numberType) qs.set('numberType', params.numberType);
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    return this.request('GET', `/numbers/inventory/search?${qs.toString()}`);
  }

  /** Lists numbers currently owned at Telnyx / Telnyx along with import state. Admins only. */
  listOwnedCarrierNumbers(): Promise<OwnedCarrierNumber[]> {
    return this.request('GET', '/numbers/inventory/owned');
  }

  /** Imports an already-owned carrier DID into the current tenant and binds it to the SIP trunk. Admins only. */
  importOwnedNumber(payload: NumberImportRequest): Promise<DidNumberRecord> {
    return this.request('POST', '/numbers/inventory/import', payload);
  }

  /** Number shop (Sprint 9): shows the price and issues the single-use confirmation token. Admins only. */
  previewNumberOrder(payload: NumberPreviewRequest): Promise<NumberPreviewResponse> {
    return this.request('POST', '/numbers/inventory/preview', payload);
  }

  /** Number shop (Sprint 9): buys the previewed number for the caller's tenant. Admins only. */
  orderNumber(payload: NumberOrderRequest): Promise<DidNumberRecord> {
    return this.request('POST', '/numbers/inventory/order', payload);
  }

  /** Number shop (Sprint 9): returns an unused number to the carrier. Refused (409) while a flow or campaign uses it. */
  releaseNumber(id: string): Promise<void> {
    return this.request('POST', `/numbers/${encodeURIComponent(id)}/release`);
  }

  listRingGroups(): Promise<RingGroupRecord[]> {
    return this.request('GET', '/ring-groups');
  }

  createRingGroup(payload: CreateRingGroupRequest): Promise<RingGroupRecord> {
    return this.request('POST', '/ring-groups', payload);
  }

  deleteRingGroup(id: string): Promise<void> {
    return this.request('DELETE', `/ring-groups/${encodeURIComponent(id)}`);
  }

  wallboardMetrics(): Promise<WallboardMetrics> {
    return this.request('GET', '/wallboard/metrics');
  }

  /** Sprint 7 (spec 25): listen, whisper or barge on an agent who is on an answered call. 409 `agent_not_on_call` otherwise. */
  superviseAgent(agentUserId: string, mode: SupervisorInterventionMode): Promise<SupervisorInterventionResponse> {
    return this.request('POST', `/supervisor/agents/${encodeURIComponent(agentUserId)}/${mode}`);
  }

  /** Sprint 12 (spec 39): the audit trail, newest first. Admins only. Pass `nextCursor` back as `cursor` for the next page. */
  listAuditEvents(query: { cursor?: string; limit?: number; action?: AuditAction } = {}): Promise<AuditEventPage> {
    const qs = new URLSearchParams();
    if (query.cursor) qs.set('cursor', query.cursor);
    if (query.limit !== undefined) qs.set('limit', String(query.limit));
    if (query.action) qs.set('action', query.action);
    const suffix = qs.toString();
    return this.request('GET', `/audit${suffix ? `?${suffix}` : ''}`);
  }

  listCallFlows(): Promise<CallFlowRecord[]> {
    return this.request('GET', '/call-flows');
  }

  createCallFlow(payload: CreateCallFlowRequest): Promise<CallFlowRecord> {
    return this.request('POST', '/call-flows', payload);
  }

  listCallFlowVersions(id: string): Promise<CallFlowVersionRecord[]> {
    return this.request('GET', `/call-flows/${encodeURIComponent(id)}/versions`);
  }

  restoreCallFlowVersion(id: string, version: number): Promise<CallFlowRecord> {
    return this.request('POST', `/call-flows/${encodeURIComponent(id)}/versions/${version}/restore`);
  }

  updateCallFlow(id: string, payload: UpdateCallFlowRequest): Promise<CallFlowRecord> {
    return this.request('PATCH', `/call-flows/${encodeURIComponent(id)}`, payload);
  }

  listVoicemails(): Promise<VoicemailRecord[]> {
    return this.request('GET', '/voicemails');
  }

  markVoicemail(id: string, listened: boolean): Promise<VoicemailRecord> {
    return this.request('PATCH', `/voicemails/${encodeURIComponent(id)}`, { listened });
  }

  listRecordings(): Promise<CallRecordingRecord[]> {
    return this.request('GET', '/recordings');
  }

  /** Downloads protected audio with the Bearer token (an `<audio src>` could not send it). */
  async fetchAudio(path: string): Promise<Blob> {
    const token = await this.store.getAccessToken();
    if (!token) throw new ApiClientError('Not authenticated', 401, 'unauthorized');
    const res = await fetch(`${this.baseUrl}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new ApiClientError(`HTTP ${res.status}`, res.status);
    return res.blob();
  }

  listUsers(): Promise<TenantUserRecord[]> {
    return this.request('GET', '/users');
  }

  inviteUser(payload: InviteUserRequest): Promise<InviteUserResponse> {
    return this.request('POST', '/users/invite', payload);
  }

  updateUser(id: string, payload: UpdateUserRequest): Promise<TenantUserRecord> {
    return this.request('PATCH', `/users/${encodeURIComponent(id)}`, payload);
  }

  /** Sprint 8 task 8.6/8.7: stores the disposition of a call. 409 when the call already has one. */
  recordDisposition(payload: RecordDispositionRequest): Promise<DispositionRecord> {
    return this.request('POST', '/dispositions', payload);
  }

  /** Sprint 8 task 8.8: campaign contact and connection rates, disposition breakdown, per-agent counts (Supervisors). */
  campaignAnalytics(campaignId: string): Promise<CampaignAnalytics> {
    return this.request('GET', `/dispositions/campaigns/${encodeURIComponent(campaignId)}/analytics`);
  }

  /** Billing (Sprint 9, ADMIN only): balance, usage for an inclusive UTC date range, and issued invoices. */
  billingBalance(): Promise<BillingBalanceResponse> {
    return this.request('GET', '/billing/balance');
  }

  billingUsage(params: { from: string; to: string; limit?: number }): Promise<BillingUsageResponse> {
    const qs = new URLSearchParams({ from: params.from, to: params.to });
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    return this.request('GET', `/billing/usage?${qs.toString()}`);
  }

  billingInvoices(): Promise<InvoiceRecord[]> {
    return this.request('GET', '/billing/invoices');
  }

  billingSubscription(): Promise<SubscriptionSummary> {
    return this.request('GET', '/billing/subscription');
  }

  /** Messaging channel readiness (names of missing server settings only). Administrators. */
  messagingChannels(): Promise<MessagingChannelStatus> {
    return this.request('GET', '/messaging/channels');
  }

  listAutomations(): Promise<AutomationRuleRecord[]> {
    return this.request('GET', '/automations');
  }

  createAutomation(payload: CreateAutomationRuleRequest): Promise<AutomationRuleRecord> {
    return this.request('POST', '/automations', payload);
  }

  updateAutomation(id: string, payload: UpdateAutomationRuleRequest): Promise<AutomationRuleRecord> {
    return this.request('PATCH', `/automations/${encodeURIComponent(id)}`, payload);
  }

  deleteAutomation(id: string): Promise<void> {
    return this.request('DELETE', `/automations/${encodeURIComponent(id)}`);
  }

  listWebhookHosts(): Promise<WebhookHostsRecord> {
    return this.request('GET', '/webhook-hosts');
  }

  saveWebhookHosts(payload: UpdateWebhookHostsRequest): Promise<WebhookHostsRecord> {
    return this.request('PUT', '/webhook-hosts', payload);
  }

  listAutomationTasks(): Promise<AutomationTaskRecord[]> {
    return this.request('GET', '/automation-tasks');
  }

  /** Sprint 10 inbox: conversations visible to the caller (supervisors: all; agents: unassigned and their own). */
  listConversations(status?: ConversationStatus): Promise<ConversationRecord[]> {
    return this.request('GET', `/inbox/conversations${status ? `?status=${status}` : ''}`);
  }

  listConversationMessages(id: string): Promise<MessageRecord[]> {
    return this.request('GET', `/inbox/conversations/${encodeURIComponent(id)}/messages`);
  }

  /** Queues a message (202, status QUEUED). Free text or a template from the closed list. */
  sendConversationMessage(id: string, payload: SendMessageRequest): Promise<MessageRecord> {
    return this.request('POST', `/inbox/conversations/${encodeURIComponent(id)}/messages`, payload);
  }

  updateConversation(id: string, payload: PatchConversationRequest): Promise<ConversationRecord> {
    return this.request('PATCH', `/inbox/conversations/${encodeURIComponent(id)}`, payload);
  }

  listCdrs(params: { limit?: number; offset?: number; disposition?: string } = {}): Promise<CdrListResponse> {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    if (params.disposition) qs.set('disposition', params.disposition);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request('GET', `/calls/cdrs${suffix}`);
  }

  /** Sprint 7 task 7.8: historical call volume per UTC day, week or month (Supervisors and above). */
  reportVolume(params: { granularity: ReportGranularity; from: string; to: string }): Promise<VolumeReportResponse> {
    return this.request('GET', `/reports/volume?${new URLSearchParams(params).toString()}`);
  }

  /** Sprint 7 task 7.8: agent performance over a UTC date range (Supervisors and above). */
  reportAgents(params: { from: string; to: string }): Promise<AgentReportResponse> {
    return this.request('GET', `/reports/agents?${new URLSearchParams(params).toString()}`);
  }

  /** Sprint 7 task 7.8: call count per UTC hour of the day, 24 rows (Supervisors and above). */
  reportPeakHours(params: { from: string; to: string }): Promise<PeakHoursReportResponse> {
    return this.request('GET', `/reports/peak-hours?${new URLSearchParams(params).toString()}`);
  }

  /** Sprint 8 task 8.1: campaign list and CRUD (Supervisors read, Admins write). */
  listCampaigns(): Promise<CampaignRecord[]> {
    return this.request('GET', '/campaigns');
  }

  getCampaign(id: string): Promise<CampaignRecord> {
    return this.request('GET', `/campaigns/${encodeURIComponent(id)}`);
  }

  createCampaign(payload: CreateCampaignRequest): Promise<CampaignRecord> {
    return this.request('POST', '/campaigns', payload);
  }

  updateCampaign(id: string, payload: UpdateCampaignRequest): Promise<CampaignRecord> {
    return this.request('PATCH', `/campaigns/${encodeURIComponent(id)}`, payload);
  }

  deleteCampaign(id: string): Promise<void> {
    return this.request('DELETE', `/campaigns/${encodeURIComponent(id)}`);
  }

  /**
   * Sprint 8 task 8.2: uploads a contact list. The CSV text is the raw body (`text/csv`, at most 2 MB); the column
   * mapping travels as JSON in the `mapping` query parameter. Not JSON, so the request does not go through `request()`.
   */
  async importCampaignContacts(id: string, csvText: string, mapping: ContactImportMapping): Promise<ContactImportResult> {
    const token = await this.store.getAccessToken();
    if (!token) throw new ApiClientError('Not authenticated', 401, 'unauthorized');
    const qs = new URLSearchParams({ mapping: JSON.stringify(mapping) });
    const res = await fetch(`${this.baseUrl}/campaigns/${encodeURIComponent(id)}/contacts/import?${qs.toString()}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/csv' },
      body: csvText,
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as { error?: string; issues?: unknown }) : null;
    if (!res.ok) throw new ApiClientError(json?.error ?? `HTTP ${res.status}`, res.status, json?.error ?? null);
    return json as ContactImportResult;
  }

  /** Sprint 8 task 8.9: the tenant-wide Do-Not-Call list (Supervisors read, Admins change). */
  listTenantDnc(): Promise<DncEntryRecord[]> {
    return this.request('GET', '/dnc');
  }

  addTenantDnc(payload: AddDncRequest): Promise<DncEntryRecord> {
    return this.request('POST', '/dnc', payload);
  }

  removeTenantDnc(id: string): Promise<void> {
    return this.request('DELETE', `/dnc/${encodeURIComponent(id)}`);
  }

  listCampaignDnc(campaignId: string): Promise<DncEntryRecord[]> {
    return this.request('GET', `/campaigns/${encodeURIComponent(campaignId)}/dnc`);
  }

  addCampaignDnc(campaignId: string, payload: AddDncRequest): Promise<DncEntryRecord> {
    return this.request('POST', `/campaigns/${encodeURIComponent(campaignId)}/dnc`, payload);
  }

  removeCampaignDnc(campaignId: string, entryId: string): Promise<void> {
    return this.request('DELETE', `/campaigns/${encodeURIComponent(campaignId)}/dnc/${encodeURIComponent(entryId)}`);
  }

  /** Sprint 8 task 8.3/8.4: the power dialer status of a campaign for this agent (queue counts, countdown, contact card). */
  dialerStatus(campaignId: string): Promise<DialerStatusRecord> {
    return this.request('GET', `/dialer/campaigns/${encodeURIComponent(campaignId)}/status`);
  }

  /** Starts this agent's dial chain (the campaign's pause runs first). 403 when the agent is not in the campaign group. */
  dialerStart(campaignId: string): Promise<DialerStatusRecord> {
    return this.request('POST', `/dialer/campaigns/${encodeURIComponent(campaignId)}/start`);
  }

  dialerPause(campaignId: string): Promise<DialerStatusRecord> {
    return this.request('POST', `/dialer/campaigns/${encodeURIComponent(campaignId)}/pause`);
  }

  dialerStop(campaignId: string): Promise<DialerStatusRecord> {
    return this.request('POST', `/dialer/campaigns/${encodeURIComponent(campaignId)}/stop`);
  }

  /** Sprint 8 task 8.5: plays the campaign's voicemail to the answering machine and hangs up the agent leg. */
  dialerVoicemailDrop(campaignId: string): Promise<VoicemailDropResponse> {
    return this.request('POST', `/dialer/campaigns/${encodeURIComponent(campaignId)}/voicemail-drop`);
  }
}
