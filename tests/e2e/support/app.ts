// Sprint 3 page contract (spec 21 §10, §11.4). WP8 implements it; this file is the only place the Sprint 3 scenarios
// touch the DOM, so the contract lives here, once.
//
// /login (public)
//   <label>Email</label> <input>         getByLabel('Email', { exact: true })
//   <label>Password</label> <input type=password>   getByLabel('Password', { exact: true })
//   <button>Sign in</button>             getByRole('button', { name: 'Sign in' })
//   data-testid="login-error"            exact texts (not role=alert: Next's route announcer already has that role):
//       401 / any other failure  "Email or password is incorrect."
//       429                      "Too many attempts. Try again in N minutes."
//       403 account_disabled     "This account is disabled. Contact your administrator."
//   ?next=  honoured only for relative paths (starts with `/`, not `//`), query string preserved; default `/phone`.
//
// (app) shell, every authenticated route
//   AuthGate: on mount refreshes silently (POST /auth/refresh); on failure -> /login?next=<current path+query>.
//   On a `session.revoked` realtime event -> stops the Softphone and goes to /login (no reload needed).
//   data-testid="user-name"   "<firstName> <lastName>"
//   data-testid="user-role"   the Role, exactly: AGENT | SUPERVISOR | ADMIN | SUPER_ADMIN
//   data-testid="logout"      button: Softphone.unregister() first (awaited, bounded), then POST /auth/logout, then /login
//
// /phone
//   Auto-registers with GET /telephony/credentials (never the dev issuer).
//   data-testid="status"      idle|registered|calling|established|terminated|failed (same six values as /dev/call)
//   data-testid="target"      dial input;  data-testid="call"  dials `target`
//   data-testid="answer" | "hangup" | "mute"   buttons;  data-testid="auto-answer"  checkbox
//   data-testid="realtime"    connected|disconnected  (socket.io /realtime)
//   data-testid="call-events" list; each received `call.event` is one child element with
//                             data-type=<type> data-call-id=<callId> data-leg=<A|B>, appended in arrival order
//   data-testid="phone-unavailable"  shown instead of registering when credentials answer 404 no_extension
//                             (e.g. a Supervisor); `status` stays `idle`. `realtime` and `call-events` still render.
//
//   Dev tools only (NEXT_PUBLIC_AZID_DEV_TOOLS === '1'; absent from a production build):
//   ?expires=<seconds>  Registerer `expires` (Kamailio clamps to 60..300). The suite uses 60 so re-REGISTERs (and
//                       therefore credential refresh, F5 403s) happen inside a test's time budget.
//   window.__azidPhone = {
//     state: string;                    // = status text
//     registrations: number;            // 2xx REGISTER responses since page load
//     lastRegisterStatusCode?: number;
//     registerStatusCodes: number[];    // every final REGISTER response seen by the Registerer (after sip.js's own
//                                       // digest round), in order, e.g. [200, 200, 403, 200]
//     credentialFetches: number;        // successful GET /telephony/credentials since page load
//     sipUsername: string | null;       // current authorizationUsername `<expiry>:<sipUser>` (not a secret)
//     lastCallStatusCode?: number;      // final non-2xx response to the last outgoing INVITE (undefined on 2xx)
//     invitesReceived: number;
//     reinvite(): Promise<void>;
//     getStats(): Promise<PhoneStats>;  // same shape as /dev/call (support/phone.ts)
//   }
import { expect, type APIRequestContext, type BrowserContext, type Page, type Response } from '@playwright/test';
import { openUa } from '../../helpers/sip-probe.mjs';
import { envValue } from './stack.js';

/** The API the web dev server talks to (NEXT_PUBLIC_API_URL). Runs with SIP_CREDENTIAL_TTL_SECONDS=90. */
export const AUTH_API_URL = process.env.AZID_E2E_AUTH_API_URL ?? 'http://localhost:4000';
/** Must equal WEB_ORIGIN byte for byte (API Origin check, Kamailio WS Origin check). */
export const WEB_URL = 'http://localhost:3000';
export const E2E_SIP_TTL_SECONDS = 90;
export const LOGIN_ERROR_TEXT = 'Email or password is incorrect.';
export const DISABLED_TEXT = 'This account is disabled. Contact your administrator.';
export const FIXTURE_AORS = ['devtest-1001', 'devtest-1002', 'devother-1001', 'devother-1002'] as const;

export type Slug = 'devtest' | 'devother';
/** `1001`/`1002` are Agents with an Extension; `sup` is the Supervisor without one (seed-dev, spec 21 §4). */
export type Who = '1001' | '1002' | 'sup' | 'admin';

export const fixtureEmail = (slug: Slug, who: Who): string => `${slug}-${who}@example.invalid`;

export function fixturePassword(): string {
  const v = envValue('DEV_FIXTURE_PASSWORD');
  if (!v) throw new Error('DEV_FIXTURE_PASSWORD is not set (job env or root .env; spec 21 §5, WP0 gen-env)');
  return v;
}

const authHeaders = { origin: WEB_URL, 'x-azid-csrf': '1' };

/**
 * Red-phase guard: names the missing piece instead of failing on a vague locator timeout. A route that does not exist
 * answers Nest's/Next's 404; an existing one answers 400/401/403 to these probes.
 */
export async function assertAuthPrerequisites(request: APIRequestContext): Promise<void> {
  const problems: string[] = [];
  const login = await request.post(`${AUTH_API_URL}/auth/login`, { headers: authHeaders, data: {}, failOnStatusCode: false });
  if (login.status() === 404) problems.push(`POST ${AUTH_API_URL}/auth/login returned 404 (WP1, spec 21 §6)`);
  const refresh = await request.post(`${AUTH_API_URL}/auth/refresh`, { headers: authHeaders, failOnStatusCode: false });
  if (refresh.status() === 404) problems.push(`POST ${AUTH_API_URL}/auth/refresh returned 404 (WP1, spec 21 §6)`);
  const creds = await request.get(`${AUTH_API_URL}/telephony/credentials`, { failOnStatusCode: false });
  if (creds.status() === 404) problems.push(`GET ${AUTH_API_URL}/telephony/credentials returned 404 without a token (WP3, spec 21 §6)`);
  for (const p of ['/login', '/phone']) {
    const r = await request.get(`${WEB_URL}${p}`, { failOnStatusCode: false, maxRedirects: 0 });
    if (r.status() === 404) problems.push(`GET ${WEB_URL}${p} returned 404 (WP8, spec 21 §10)`);
  }
  if (problems.length) throw new Error(`E2E prerequisites missing:\n - ${problems.join('\n - ')}`);
}

// ---------- login / logout ----------

export const loginError = (page: Page) => page.getByTestId('login-error');

export async function submitLogin(page: Page, email: string, password: string): Promise<Response> {
  const res = page.waitForResponse((r) => r.url() === `${AUTH_API_URL}/auth/login` && r.request().method() === 'POST');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  return res;
}

export interface AppSession {
  page: Page;
  /** Access JWT from the login response (memory-only in the app; tests use it for API probes). */
  accessToken: string;
  /** Session id (`sid` claim). */
  sid: string;
}

export const jwtClaims = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;

/** Logs in through /login?next=<path> and waits until the app shows `path`. */
export async function openApp(context: BrowserContext, slug: Slug, who: Who, path = '/phone', page?: Page): Promise<AppSession> {
  const p = page ?? (await context.newPage());
  await p.goto(`/login?next=${encodeURIComponent(path)}`);
  const res = await submitLogin(p, fixtureEmail(slug, who), fixturePassword());
  expect(res.status(), `login of ${fixtureEmail(slug, who)}`).toBe(200);
  const body = (await res.json()) as { accessToken: string };
  const target = new URL(path, WEB_URL);
  await expect(p).toHaveURL((u) => u.pathname === target.pathname);
  return { page: p, accessToken: body.accessToken, sid: String(jwtClaims(body.accessToken).sid) };
}

export interface PhoneOpts {
  /** Registerer expires via the dev-tools `?expires=` knob. */
  expires?: number;
  autoAnswer?: boolean;
}

export const phonePath = (opts: PhoneOpts = {}): string => (opts.expires ? `/phone?expires=${opts.expires}` : '/phone');

/** Logs an Agent in on /phone and waits for `registered`. */
export async function openPhoneApp(context: BrowserContext, slug: Slug, ext: '1001' | '1002', opts: PhoneOpts = {}): Promise<AppSession> {
  const s = await openApp(context, slug, ext, phonePath(opts));
  await expect(s.page.getByTestId('status')).toHaveText('registered', { timeout: 20_000 });
  if (opts.autoAnswer) await s.page.getByTestId('auto-answer').check();
  return s;
}

export async function logout(page: Page): Promise<void> {
  await page.getByTestId('logout').click();
  await expect(page).toHaveURL((u) => u.pathname === '/login', { timeout: 10_000 });
}

/** The current refresh cookie value for the API host, if any. The value is a secret: never print it. */
export async function refreshCookie(context: BrowserContext): Promise<string | undefined> {
  return (await context.cookies(`${AUTH_API_URL}/auth`)).find((c) => c.name === 'azid_rt')?.value;
}

/** POST /auth/refresh with an explicit cookie, the way an attacker replaying a stolen cookie would. */
export function refreshWithCookie(request: APIRequestContext, cookie: string) {
  return request.post(`${AUTH_API_URL}/auth/refresh`, {
    headers: { ...authHeaders, cookie: `azid_rt=${cookie}` },
    failOnStatusCode: false,
  });
}

// ---------- phone ----------

export const status = (page: Page) => page.getByTestId('status');

export async function dial(page: Page, target: string): Promise<void> {
  await page.getByTestId('target').fill(target);
  await page.getByTestId('call').click();
}

export async function dialEstablished(page: Page, target: string): Promise<void> {
  await dial(page, target);
  await expect(status(page)).toHaveText('established', { timeout: 20_000 });
}

export async function hangupAndWait(page: Page): Promise<void> {
  await page.getByTestId('hangup').click();
  await expect(status(page)).toHaveText('terminated');
}

export const devPhone = <T>(page: Page, key: string): Promise<T> =>
  page.evaluate((k) => {
    const h = (window as unknown as { __azidPhone?: Record<string, unknown> }).__azidPhone;
    if (!h) throw new Error('window.__azidPhone is not set on /phone (dev tools build, spec 21 §10)');
    return h[k] as T;
  }, key);

export interface UiCallEvent {
  type: string;
  callId: string | null;
  leg: string | null;
}

export const callEvents = (page: Page): Promise<UiCallEvent[]> =>
  page
    .getByTestId('call-events')
    .locator('[data-type]')
    .evaluateAll((els) =>
      els.map((e) => ({
        type: e.getAttribute('data-type') ?? '',
        callId: e.getAttribute('data-call-id'),
        leg: e.getAttribute('data-leg'),
      })),
    );

/** True when `wanted` appears in `seen` in order (other entries may sit in between). */
export function inOrder(seen: readonly string[], wanted: readonly string[]): boolean {
  let i = 0;
  for (const s of seen) if (s === wanted[i]) i++;
  return i === wanted.length;
}

/** Collects every GET /telephony/credentials 200 body the page receives (latest last). Holds secrets: never print. */
export function captureCredentials(
  page: Page,
): Array<{ sip: { username: string; password: string }; ttlSeconds: number; expiresAt: string; refreshAt: string }> {
  const seen: Array<{ sip: { username: string; password: string }; ttlSeconds: number; expiresAt: string; refreshAt: string }> = [];
  page.on('response', (r) => {
    if (r.url() === `${AUTH_API_URL}/telephony/credentials` && r.request().method() === 'GET' && r.status() === 200) {
      r.json()
        .then((b) => seen.push(b as (typeof seen)[number]))
        .catch(() => undefined);
    }
  });
  return seen;
}

// ---------- raw SIP over WSS from the host (scenario 10) ----------

/**
 * One REGISTER with `Expires: 0` (a de-registration: no binding is ever created) through Kamailio's dev publish,
 * answering the digest challenge with the given credential. Returns every final status, e.g. [401, 403].
 */
export async function sipRegisterProbe(username: string, password: string): Promise<Array<number | null>> {
  const sipUser = username.split(':')[1] ?? '';
  const ua = await openUa({
    host: '127.0.0.1',
    port: 7443,
    origin: WEB_URL,
    domain: 'azidtalk.local',
    user: sipUser,
    servername: 'localhost',
  });
  try {
    const r = await ua.register({ authUser: username, password, expires: 0, timeoutMs: 6_000 });
    return r.statuses as Array<number | null>;
  } finally {
    ua.ws.close();
  }
}
