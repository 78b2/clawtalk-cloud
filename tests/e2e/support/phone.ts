// Page contract for `/dev/call` (spec 20 §9). WP7 implements it; these helpers are the only place the suite
// touches the DOM, so the contract is defined here in one place:
//
//   data-testid="tenant"         text input or <select>  (devtest | devother)
//   data-testid="extension"      text input              (^[0-9]{3,6}$)
//   data-testid="target"         text input              (extension for "Call extension")
//   data-testid="auto-answer"    checkbox
//   data-testid="register" | "call-9196" | "call-9197" | "call-extension" | "hangup" | "mute"   buttons
//   data-testid="status"         text: idle|registered|calling|established|terminated|failed
//   data-testid="remote-audio"   <audio autoplay>
//
//   Query params (dev page only): ?api=<issuer base URL>  default NEXT_PUBLIC_API_URL ?? http://localhost:4000
//                                 ?expires=<seconds>      Registerer `expires` (default sip.js 600)
//
//   Sprint 3 (spec 21 D28): the page now runs on the promoted `Softphone` class; this contract is unchanged. The suite
//   always passes `?api=`: the default API (4000) runs with the E2E SIP TTL of 90 s (spec 21 §11.4) and would expire
//   the dev page's credentials in the middle of the longer Sprint 2 scenarios, so they use API_DEV_URL (4003, the
//   `.env` TTL) instead.
//
//   window.__azidPhone = {
//     state: string;                 // same value as the status text
//     registrations: number;         // count of 2xx REGISTER responses since load
//     lastRegisterStatusCode?: number;
//     invitesReceived: number;       // incoming INVITEs (Invitation) since load
//     reinvite(): Promise<void>;     // session.invite() on the established session
//     getStats(): Promise<{
//       packetsReceived: number; packetsSent: number; totalAudioEnergy: number;  // inbound-rtp / outbound-rtp audio
//       codec: string;            // mimeType, e.g. 'audio/opus'
//       clockRate: number;        // 48000
//       localCandidateType: string; remoteCandidateType: string;  // selected (nominated, succeeded) pair
//       relayProtocol?: string;   // local relay candidate's relayProtocol: 'udp' | 'tcp' | 'tls'
//     }>;
//   }
import { expect, type BrowserContext, type Page } from '@playwright/test';

export const API_URL = process.env.AZID_E2E_API_URL ?? 'http://localhost:4000';
/** Fourth API instance: dev issuer at the `.env` SIP TTL, for the Sprint 2 `/dev/call` regression (spec 21 §11.4 #13). */
export const API_DEV_URL = process.env.AZID_E2E_API_DEV_URL ?? 'http://localhost:4003';
/** Second API instance with TURN_URLS set to the `turns:` entry only (scenario 5). */
export const API_TURNS_ONLY_URL = process.env.AZID_E2E_API_TURNS_URL ?? 'http://localhost:4001';
/** Third API instance with SIP_CREDENTIAL_TTL_SECONDS=60 (scenario 12). */
export const API_SHORT_TTL_URL = process.env.AZID_E2E_API_TTL_URL ?? 'http://localhost:4002';
/** Production build of the web app without NEXT_PUBLIC_AZID_DEV_TOOLS (scenario 13). */
export const WEB_PROD_URL = process.env.AZID_E2E_WEB_PROD_URL ?? 'http://127.0.0.1:3100';

export type Status = 'idle' | 'registered' | 'calling' | 'established' | 'terminated' | 'failed';

export interface PhoneStats {
  packetsReceived: number;
  packetsSent: number;
  totalAudioEnergy: number;
  codec: string;
  clockRate: number;
  localCandidateType: string;
  remoteCandidateType: string;
  relayProtocol?: string;
}

export interface PhoneOptions {
  tenant: 'devtest' | 'devother';
  extension: string;
  api?: string;
  expires?: number;
  autoAnswer?: boolean;
}

/** Fails with the two red-phase reasons spelled out, instead of a vague locator timeout. */
async function assertPrerequisites(page: Page, opts: PhoneOptions, url: string): Promise<void> {
  const problems: string[] = [];
  const api = opts.api ?? API_DEV_URL;
  const issuer = await page.request.post(`${api}/dev/telephony/credentials`, {
    data: { tenantSlug: opts.tenant, extension: opts.extension },
    failOnStatusCode: false,
  });
  if (issuer.status() !== 200) {
    problems.push(`dev credential issuer POST ${api}/dev/telephony/credentials returned ${issuer.status()} (WP5, spec 20 §8)`);
  }
  const res = await page.goto(url);
  if (res?.status() !== 200) problems.push(`GET ${url} returned ${res?.status() ?? 'no response'} (WP7, spec 20 §9)`);
  if (problems.length) throw new Error(`E2E prerequisites missing:\n - ${problems.join('\n - ')}`);
}

export async function openPhone(context: BrowserContext, opts: PhoneOptions): Promise<Page> {
  const page = await context.newPage();
  const qs = new URLSearchParams();
  qs.set('api', opts.api ?? API_DEV_URL);
  if (opts.expires) qs.set('expires', String(opts.expires));
  const url = `/dev/call?${qs.toString()}`;
  await assertPrerequisites(page, opts, url);

  const tenant = page.getByTestId('tenant');
  if ((await tenant.evaluate((el) => el.tagName)) === 'SELECT') await tenant.selectOption(opts.tenant);
  else await tenant.fill(opts.tenant);
  await page.getByTestId('extension').fill(opts.extension);
  if (opts.autoAnswer) await page.getByTestId('auto-answer').check();
  await expect(status(page)).toHaveText('idle');
  return page;
}

export const status = (page: Page) => page.getByTestId('status');

export async function register(page: Page): Promise<void> {
  await page.getByTestId('register').click();
  await expect(status(page)).toHaveText('registered', { timeout: 15_000 });
}

export async function openRegistered(context: BrowserContext, opts: PhoneOptions): Promise<Page> {
  const page = await openPhone(context, opts);
  await register(page);
  return page;
}

export async function call(page: Page, button: 'call-9196' | 'call-9197' | 'call-extension', target?: string): Promise<void> {
  if (target !== undefined) await page.getByTestId('target').fill(target);
  await page.getByTestId(button).click();
}

export async function callEstablished(page: Page, button: 'call-9196' | 'call-9197' | 'call-extension', target?: string): Promise<void> {
  await call(page, button, target);
  await expect(status(page)).toHaveText('established', { timeout: 20_000 });
}

export async function hangup(page: Page): Promise<void> {
  await page.getByTestId('hangup').click();
}

export const getStats = (page: Page): Promise<PhoneStats> =>
  page.evaluate(async () => {
    const phone = (window as unknown as { __azidPhone?: { getStats(): Promise<PhoneStats> } }).__azidPhone;
    if (!phone) throw new Error('window.__azidPhone is not set (spec 20 §9)');
    return phone.getStats();
  });

export const phoneProp = <T>(page: Page, key: string): Promise<T> =>
  page.evaluate((k) => (window as unknown as { __azidPhone: Record<string, unknown> }).__azidPhone[k] as T, key);

/** Asserts real, relayed opus audio in the browser (spec 20 §10.4 scenario 2). */
export async function expectRelayedOpusAudio(page: Page, min: { packets: number; energy: number }): Promise<PhoneStats> {
  const s = await getStats(page);
  expect(s.packetsReceived, 'inbound packetsReceived').toBeGreaterThan(min.packets);
  expect(s.totalAudioEnergy, 'inbound totalAudioEnergy').toBeGreaterThan(min.energy);
  expect(s.codec.toLowerCase()).toBe('audio/opus');
  expect(s.clockRate).toBe(48000);
  expect(s.localCandidateType, 'selected pair must be TURN relay (D2)').toBe('relay');
  return s;
}

/** Energy gained over `ms` (totalAudioEnergy is cumulative). */
export async function energyDelta(page: Page, ms: number): Promise<{ energy: number; packets: number }> {
  const a = await getStats(page);
  await page.waitForTimeout(ms);
  const b = await getStats(page);
  return { energy: b.totalAudioEnergy - a.totalAudioEnergy, packets: b.packetsReceived - a.packetsReceived };
}
