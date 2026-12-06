// `window.__azidPhone`: the E2E observation point (spec 20 §9, spec 21 §10). Shared by `/dev/call` and `/phone`.
// Callers decide whether to install it: `/dev/call` only exists with dev tools on, and `/phone` checks
// `NEXT_PUBLIC_AZID_DEV_TOOLS === '1'` (inlined at build time, so a production build has no handle at all).
import type { PhoneSnapshot, PhoneStats, Softphone } from './softphone';

export interface AzidPhoneHandle {
  state: string;
  held: boolean;
  dtmfLog: string;
  transferState: PhoneSnapshot['transferState'];
  registrations: number;
  lastRegisterStatusCode?: number;
  registerStatusCodes: number[];
  credentialFetches: number;
  sipUsername: string | null;
  lastCallStatusCode?: number;
  invitesReceived: number;
  micState: PhoneSnapshot['micState'];
  reinvite(): Promise<void>;
  setHeld(held: boolean): Promise<void>;
  sendDtmf(digit: string): Promise<void>;
  blindTransfer(target: string): Promise<void>;
  getStats(): Promise<PhoneStats>;
}

declare global {
  interface Window {
    __azidPhone?: AzidPhoneHandle;
  }
}

export interface DevHandle {
  sync(snapshot: PhoneSnapshot): void;
  countCredentialFetch(): void;
  remove(): void;
}

export function installDevHandle(currentPhone: () => Softphone | null): DevHandle {
  const noPhone = () => Promise.reject(new Error('no phone'));
  const handle: AzidPhoneHandle = {
    state: 'idle',
    held: false,
    dtmfLog: '',
    transferState: 'idle',
    registrations: 0,
    registerStatusCodes: [],
    credentialFetches: 0,
    sipUsername: null,
    invitesReceived: 0,
    micState: 'live',
    reinvite: () => currentPhone()?.reinvite() ?? noPhone(),
    setHeld: (held) => currentPhone()?.setHeld(held) ?? noPhone(),
    sendDtmf: (digit) => currentPhone()?.sendDtmf(digit) ?? noPhone(),
    blindTransfer: (target) => currentPhone()?.blindTransfer(target) ?? noPhone(),
    getStats: () => currentPhone()?.getStats() ?? noPhone(),
  };
  window.__azidPhone = handle;
  return {
    sync(s) {
      handle.state = s.status;
      handle.held = s.held;
      handle.dtmfLog = s.dtmfLog;
      handle.transferState = s.transferState;
      handle.registrations = s.registrations;
      handle.lastRegisterStatusCode = s.lastRegisterStatusCode;
      handle.registerStatusCodes = [...s.registerStatusCodes];
      handle.sipUsername = s.sipUsername;
      handle.lastCallStatusCode = s.lastCallStatusCode;
      handle.invitesReceived = s.invitesReceived;
      handle.micState = s.micState;
    },
    countCredentialFetch() {
      handle.credentialFetches += 1;
    },
    remove() {
      if (window.__azidPhone === handle) delete window.__azidPhone;
    },
  };
}
