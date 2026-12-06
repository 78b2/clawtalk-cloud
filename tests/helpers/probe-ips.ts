// Central IP registry for the stack-backed suites (smoke + E2E). Every IP a test uses is declared here, once:
//   - SERVICE_IPS: the fixed `ipv4_address` of each compose service (must match compose.yaml; asserted by
//     tests/repo/stack-test-isolation.test.ts).
//   - PROBE_IPS: the fixed IP each throwaway probe container takes on `<project>_<network>` (`docker run --ip`).
//     Two probes with the same IP fail with "Address already in use", so each slot has exactly one owner file,
//     and every slot lives in the probe band (host octet PROBE_BAND.min..max), far above Docker's dynamic
//     allocations (which start at .2) and the service IPs.
// Adding a probe: pick a free IP in the band, add a slot here, import it from the smoke file. The repo test
// rejects duplicates, collisions with services/gateways, and inline `ip: '...'` literals in suites.
// Dependency-free on purpose (imported by the repo tests and the lock without touching Docker).

export type StackNetwork = 'edge' | 'voice' | 'data';
export type ProbeNetwork = 'edge' | 'voice';

/** compose.yaml `networks.*.ipam.config[0].subnet` (all /24). */
export const SUBNETS: Readonly<Record<StackNetwork, string>> = {
  edge: '10.0.20.0/24',
  voice: '10.0.10.0/24',
  data: '10.0.30.0/24',
};

/** Docker's bridge gateway on each network (host side; in the FS ESL ACL for voice). */
export const GATEWAY_IPS: Readonly<Record<StackNetwork, string>> = {
  edge: '10.0.20.1',
  voice: '10.0.10.1',
  data: '10.0.30.1',
};

/** Fixed `ipv4_address` of every compose service, keyed `<service><Network>`. */
export const SERVICE_IPS = {
  kamailioEdge: '10.0.20.10',
  rtpengineEdge: '10.0.20.20',
  coturnEdge: '10.0.20.30',
  kamailioVoice: '10.0.10.10',
  freeswitchVoice: '10.0.10.11',
  rtpengineVoice: '10.0.10.20',
  redisVoice: '10.0.10.40',
} as const;

/**
 * Addresses used only as *targets* (never bound by anything the tests start). `dataPeer` stands for a host on the
 * data network (Postgres' side) in the TURN relay-scope check: coturn must refuse it whatever answers there.
 */
export const TARGET_IPS = {
  dataPeer: '10.0.30.10',
} as const;

/** Host-octet band reserved for probe containers on edge/voice. */
export const PROBE_BAND = { min: 90, max: 127 } as const;

export interface ProbeSlot {
  readonly network: ProbeNetwork;
  readonly ip: string;
  /** The one smoke/E2E file allowed to use this slot (path relative to tests/). */
  readonly owner: string;
  readonly purpose: string;
}

const slot = (network: ProbeNetwork, ip: string, owner: string, purpose: string): ProbeSlot =>
  Object.freeze({ network, ip, owner, purpose });

export const PROBE_IPS = {
  tollFraudEdge: slot('edge', '10.0.20.99', 'smoke/toll-fraud.smoke.test.ts', 'UDP INVITE gate + ban sequence (IP named by spec 20)'),
  tollFraudVoice: slot('voice', '10.0.10.99', 'smoke/toll-fraud.smoke.test.ts', 'UDP INVITE gate from voice (IP named by spec 20)'),
  tollFraudNoCredEdge: slot(
    'edge',
    '10.0.20.94',
    'smoke/toll-fraud.smoke.test.ts',
    'credential-less REGISTERs must not count toward a ban',
  ),
  turnEdge: slot('edge', '10.0.20.95', 'smoke/turn.smoke.test.ts', 'TURN client -> coturn'),
  wssSinkVoice: slot('voice', '10.0.10.96', 'smoke/kamailio-wss.smoke.test.ts', 'UDP sink: foreign next hop must receive nothing'),
  wssEdge: slot('edge', '10.0.20.97', 'smoke/kamailio-wss.smoke.test.ts', 'WSS client -> Kamailio 7443'),
  sprint2Voice: slot('voice', '10.0.10.98', 'smoke/sprint2-stack.smoke.test.ts', 'FS ACL: INVITE from a non-Kamailio voice IP'),
  wsRateEdge: slot('edge', '10.0.20.100', 'smoke/kamailio-ws.smoke.test.ts', 'L-c: WS handshake 301st -> 429'),
  f2BindEdge: slot('edge', '10.0.20.101', 'smoke/kamailio-dialog.smoke.test.ts', 'F2: second WS connection BYE + forged From -> 403'),
  revokeEdge: slot('edge', '10.0.20.102', 'smoke/kamailio-auth.smoke.test.ts', 'F5: live 9196 dialog revoked during call'),
  eslVoice: slot('voice', '10.0.10.100', 'smoke/freeswitch.smoke.test.ts', 'L-j: ESL from non-loopback voice IP refused'),
  fsDialplanEdge: slot('edge', '10.0.20.103', 'smoke/freeswitch.smoke.test.ts', 'Dialplan uuid_dump: 9196 + bridged 1001->1002 variables'),
  wsRateOtherEdge: slot('edge', '10.0.20.104', 'smoke/kamailio-ws.smoke.test.ts', 'L-c: second IP stays 101 while wsRateEdge is 429'),
  hardeningEdge: slot(
    'edge',
    '10.0.20.105',
    'smoke/kamailio-hardening.smoke.test.ts',
    'H1 revoked + stray/duplicate credentials, M2 forged identity, uuid_dump checks',
  ),
  hardeningBanEdge: slot(
    'edge',
    '10.0.20.106',
    'smoke/kamailio-hardening.smoke.test.ts',
    'H1: duplicate credential headers count toward an ipban',
  ),
  forkEdge: slot(
    'edge',
    '10.0.20.107',
    'smoke/kamailio-hardening.smoke.test.ts',
    'L5: forked call, ringing device may not act in the dialog',
  ),
} as const satisfies Record<string, ProbeSlot>;

export type ProbeSlotName = keyof typeof PROBE_IPS;

/** Docker label put on every probe container, so a later run can reap leftovers of a killed run. */
export const PROBE_LABEL = 'azidtalk.test-probe';
/** Probe container name prefix (older runs predate the label). */
export const PROBE_NAME_PREFIX = 'azid-probe-';
