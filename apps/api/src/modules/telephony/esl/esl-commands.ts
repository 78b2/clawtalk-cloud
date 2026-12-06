import { SIP_USER_RE } from '../../../common/contracts/index.js';

export const ESL_HANGUP_CAUSES = [
  'NORMAL_CLEARING',
  'USER_BUSY',
  'NO_ANSWER',
  'NO_USER_RESPONSE',
  'ALLOTTED_TIMEOUT',
  'ORIGINATOR_CANCEL',
  'CALL_REJECTED',
  'MANAGER_REQUEST',
  'NORMAL_TEMPORARY_FAILURE',
  'UNALLOCATED_NUMBER',
] as const;

export type EslHangupCause = (typeof ESL_HANGUP_CAUSES)[number];

const HANGUP_CAUSE_SET: ReadonlySet<string> = new Set(ESL_HANGUP_CAUSES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT_SLUG_RE = /^[a-z0-9]{3,20}$/;
const DESTINATION_RE = /^[0-9]{3,6}$/;
const RECORD_REL_RE = /^[a-z0-9][a-z0-9/_-]{0,160}\.wav$/i;
const FS_RECORDINGS_ROOT = '/var/lib/freeswitch/recordings';
/** `FS_ESL_NODES` entry shape; the bridge additionally rejects nodes it is not connected to. */
const NODE_RE = /^[A-Za-z0-9.-]{1,253}:[0-9]{1,5}$/;
/** Same route as the dialplan's `tenant_extension` bridge: FreeSWITCH -> Kamailio -> the registered browser. */
const SIP_DOMAIN = 'azidtalk.local';
const KAMAILIO_PATH = 'sip:10.0.10.10:5060';
const ROUTING_CONTEXT = 'azidtalk_routing';
/** The closed audio alphabet, as in routing/flow-validation.ts (every audio target is a FreeSWITCH argument). */
const LEAD_AUDIO_RE = /^(?:tone_stream:\/\/(?:%\([0-9,.]{1,60}\)|[vLl]=-?[0-9]{1,3};|;loops=[0-9]{1,2}|;){1,12}|local_stream:\/\/moh)$/;

export interface EslCommandTransport {
  api(node: string, command: string): Promise<string>;
  bgapi(node: string, command: string): Promise<string>;
}

function check(ok: boolean, what: string): void {
  if (!ok) throw new TypeError(`Invalid ${what}`);
}

/** Dial string for a browser SIP User: through Kamailio's location service, never `user/<ext>` (ADR-0002). */
function sipUserDial(sipUser: string): string {
  return `sofia/internal/${sipUser}@${SIP_DOMAIN};fs_path=${KAMAILIO_PATH}`;
}

/**
 * Supervisor intervention (spec 25, Sprint 7 tasks 7.5-7.7). The supervisor's own SIP User is dialled and the
 * channel `targetUuid` (the agent's answered leg) is handed to `eavesdrop` or `three_way`.
 */
export interface SupervisorInterventionOptions {
  /** The supervisor's tenant slug; `sipUser` must belong to it. */
  tenantSlug: string;
  /** The supervisor's own SIP User, `<tenant-slug>-<ext>`. */
  sipUser: string;
  /** The Unique-ID of the agent's answered channel, a UUID. */
  targetUuid: string;
}

interface SupervisorPlan {
  readonly vars: readonly string[];
  readonly app: 'eavesdrop' | 'three_way';
}

/**
 * The closed set of PSTN gateways, by the name each one has in a FreeSWITCH sip profile (`sofia/gateway/<name>/...`).
 * A gateway is never named from user input: only a value listed here can be dialed. `telnyx` is the default (vault 43,
 * chosen by the dialer through `selectPstnGateway`); `vonage` stays available.
 */
export const PSTN_GATEWAYS = ['telnyx', 'vonage'] as const;
export type PstnGateway = (typeof PSTN_GATEWAYS)[number];
const PSTN_GATEWAY_SET: ReadonlySet<string> = new Set(PSTN_GATEWAYS);
const E164_RE = /^\+[1-9][0-9]{6,14}$/;

/** E.164 (ITU-T): `+` then 7 to 15 digits, no leading zero after the `+`. */
export function isE164(value: string): boolean {
  return E164_RE.test(value);
}

declare const VERIFIED_DID: unique symbol;
/**
 * A caller ID that the caller has checked belongs to the tenant (a `did_numbers` row, read under `withTenant`). Only
 * `asVerifiedDid` makes one, so an unchecked string cannot reach `originateToNumber` as a caller ID.
 */
export type VerifiedDid = string & { readonly [VERIFIED_DID]: true };

/** Format check only. Tenant ownership is the caller's job: it must have read the DID under the tenant's RLS context. */
export function asVerifiedDid(value: string): VerifiedDid {
  check(isE164(value), 'caller ID');
  return value as VerifiedDid;
}

// Listen is silent in both directions: no DTMF from the supervisor, and no whisper flag.
const LISTEN_PLAN: SupervisorPlan = { vars: ['eavesdrop_indicate_failed=true', 'eavesdrop_enable_dtmf=false'], app: 'eavesdrop' };
/**
 * Whisper: the BLEG flag is set on the supervisor leg, so the supervisor is mixed into the agent only. The caller hears nothing.
 * The ALEG flag would mix the supervisor into the caller's side, which is the wrong way round (FreeSWITCH mod_dptools).
 */
const WHISPER_PLAN: SupervisorPlan = { vars: ['eavesdrop_indicate_failed=true', 'eavesdrop_enable_dtmf=false', 'eavesdrop_whisper_bleg=true'], app: 'eavesdrop' };
const BARGE_PLAN: SupervisorPlan = { vars: [], app: 'three_way' };

/**
 * The closed call-control surface (spec 21 D21). Every argument is checked against a regex or an enum before
 * anything is sent; there is no raw string command. Methods reject (never send) on invalid input.
 */
export class EslCommands {
  constructor(private readonly transport: EslCommandTransport) {}

  /**
   * `uuid_broadcast <agentCallId> <audio> bleg`: plays a prompt to the OTHER leg of an agent call (the lead, for a
   * voicemail drop). The audio is the closed alphabet only; no `$`, braces, quotes, spaces or newlines reach FreeSWITCH,
   * whose app arguments are expanded (see flow-validation.ts). It resolves on `+OK` only, which says nothing about the
   * playback. Before hanging up, wait for PLAYBACK_STOP with `PlaybackCompletion.watch` (esl/playback-completion.ts).
   */
  async playToLead(node: string, agentCallId: string, audio: string): Promise<string> {
    check(NODE_RE.test(node), 'node');
    check(UUID_RE.test(agentCallId), 'channel UUID');
    check(LEAD_AUDIO_RE.test(audio), 'audio target');
    return this.transport.api(node, `uuid_broadcast ${agentCallId.toLowerCase()} ${audio} bleg`);
  }

  /** `uuid_kill <uuid> <cause>`. */
  async hangup(node: string, uuid: string, cause: EslHangupCause = 'NORMAL_CLEARING'): Promise<string> {
    check(NODE_RE.test(node), 'node');
    check(UUID_RE.test(uuid), 'channel UUID');
    check(HANGUP_CAUSE_SET.has(cause), 'hangup cause');
    return this.transport.api(node, `uuid_kill ${uuid.toLowerCase()} ${cause}`);
  }

  /** `uuid_transfer <uuid> <dest> XML azidtalk_routing`: the dialplan (and its tenant rules) handles the rest. */
  async transfer(node: string, uuid: string, destination: string): Promise<string> {
    check(NODE_RE.test(node), 'node');
    check(UUID_RE.test(uuid), 'channel UUID');
    check(DESTINATION_RE.test(destination), 'destination');
    return this.transport.api(node, `uuid_transfer ${uuid.toLowerCase()} ${destination} XML ${ROUTING_CONTEXT}`);
  }

  /**
   * Rings `sipUser` and, on answer, sends the call into `destination` in `azidtalk_routing` (bgapi). The new leg
   * gets `origination_uuid = callId`, so it is the A-leg (`azid_call_id == Unique-ID`), and it carries the tenant
   * slug from creation on. `sipUser` must belong to `tenantSlug`.
   */
  async originateToSipUser(
    node: string,
    opts: { tenantSlug: string; sipUser: string; destination: string; callId: string },
  ): Promise<string> {
    check(NODE_RE.test(node), 'node');
    check(TENANT_SLUG_RE.test(opts.tenantSlug), 'tenantSlug');
    check(SIP_USER_RE.test(opts.sipUser) && opts.sipUser.startsWith(`${opts.tenantSlug}-`), 'sipUser');
    check(DESTINATION_RE.test(opts.destination), 'destination');
    check(UUID_RE.test(opts.callId), 'callId');

    const callId = opts.callId.toLowerCase();
    const vars = [
      `origination_uuid=${callId}`,
      `azid_tenant_slug=${opts.tenantSlug}`,
      `azid_call_id=${callId}`,
      `azid_sip_user=${opts.sipUser}`,
    ].join(',');
    return this.transport.bgapi(node, `originate {${vars}}${sipUserDial(opts.sipUser)} ${opts.destination} XML ${ROUTING_CONTEXT}`);
  }

  /**
   * PSTN originate for a campaign call (vault 11 and 03): the agent leg is the A-leg (`origination_uuid = callId`), and
   * once it answers, `bridge` dials the E.164 lead through a closed gateway with the tenant's DID as caller ID. The lead
   * leg carries the same `azid_call_id`, so it is the B-leg of this call, and a voicemail drop can play to it.
   */
  async originateToNumber(
    node: string,
    opts: {
      tenantSlug: string;
      sipUser: string;
      gateway: PstnGateway;
      destination: string;
      callerId: VerifiedDid;
      callId: string;
    },
  ): Promise<string> {
    check(NODE_RE.test(node), 'node');
    check(TENANT_SLUG_RE.test(opts.tenantSlug), 'tenantSlug');
    check(SIP_USER_RE.test(opts.sipUser) && opts.sipUser.startsWith(`${opts.tenantSlug}-`), 'sipUser');
    check(PSTN_GATEWAY_SET.has(opts.gateway), 'gateway');
    check(isE164(opts.destination), 'destination');
    check(isE164(opts.callerId), 'caller ID');
    check(UUID_RE.test(opts.callId), 'callId');

    const callId = opts.callId.toLowerCase();
    const agentVars = [
      `origination_uuid=${callId}`,
      `azid_tenant_slug=${opts.tenantSlug}`,
      `azid_call_id=${callId}`,
      `azid_sip_user=${opts.sipUser}`,
    ].join(',');
    const leadVars = [
      `azid_tenant_slug=${opts.tenantSlug}`,
      `azid_call_id=${callId}`,
      `origination_caller_id_number=${opts.callerId}`,
    ].join(',');
    return this.transport.bgapi(
      node,
      `originate {${agentVars}}${sipUserDial(opts.sipUser)} &bridge({${leadVars}}sofia/gateway/${opts.gateway}/${opts.destination})`,
    );
  }

  /** Listen (7.5): the supervisor hears the agent's channel in both directions; neither party hears the supervisor. */
  async listen(node: string, opts: SupervisorInterventionOptions): Promise<string> {
    return this.supervisorOriginate(node, opts, LISTEN_PLAN);
  }

  /** Whisper (7.6): as listen, but the supervisor is heard by the agent only (the caller hears nothing). */
  async whisper(node: string, opts: SupervisorInterventionOptions): Promise<string> {
    return this.supervisorOriginate(node, opts, WHISPER_PLAN);
  }

  /** Barge-in (7.7): the supervisor joins the agent's call as a three-way participant. */
  async barge(node: string, opts: SupervisorInterventionOptions): Promise<string> {
    return this.supervisorOriginate(node, opts, BARGE_PLAN);
  }

  /** Background originate of the supervisor's leg, running one fixed application on the target channel. */
  private supervisorOriginate(node: string, opts: SupervisorInterventionOptions, plan: SupervisorPlan): Promise<string> {
    check(NODE_RE.test(node), 'node');
    check(TENANT_SLUG_RE.test(opts.tenantSlug), 'tenantSlug');
    check(SIP_USER_RE.test(opts.sipUser) && opts.sipUser.startsWith(`${opts.tenantSlug}-`), 'sipUser');
    check(UUID_RE.test(opts.targetUuid), 'channel UUID');
    const vars = plan.vars.length > 0 ? `{${plan.vars.join(',')}}` : '';
    return this.transport.bgapi(node, `originate ${vars}${sipUserDial(opts.sipUser)} &${plan.app}(${opts.targetUuid.toLowerCase()})`);
  }

  /** Starts call recording into FreeSWITCH recordings dir (`uuid_record <uuid> start <path>`). */
  async startRecord(node: string, uuid: string, relWavPath: string): Promise<string> {
    check(NODE_RE.test(node), 'node');
    check(UUID_RE.test(uuid), 'channel UUID');
    check(RECORD_REL_RE.test(relWavPath) && !relWavPath.includes('..'), 'recording path');
    return this.transport.api(node, `uuid_record ${uuid.toLowerCase()} start ${FS_RECORDINGS_ROOT}/${relWavPath}`);
  }

  /** Stops an active call recording (`uuid_record <uuid> stop <path>`). */
  async stopRecord(node: string, uuid: string, relWavPath: string): Promise<string> {
    check(NODE_RE.test(node), 'node');
    check(UUID_RE.test(uuid), 'channel UUID');
    check(RECORD_REL_RE.test(relWavPath) && !relWavPath.includes('..'), 'recording path');
    return this.transport.api(node, `uuid_record ${uuid.toLowerCase()} stop ${FS_RECORDINGS_ROOT}/${relWavPath}`);
  }
}
