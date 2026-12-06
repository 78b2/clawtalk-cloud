// Spec 21 §11.4 — Sprint 3 E2E scenarios 1–15 (scenario 13, the Sprint 2 regression, is softphone.e2e.ts), plus
// three WP10 additions the brief names explicitly (16 session expiry, 17 logout/re-login against the F5 cutoff,
// 18 RBAC on pages). Page contract: support/app.ts. Server probes: support/stack.ts.
//
// Setup (spec 21 §11.4): the auth API (4000) runs with SIP_CREDENTIAL_TTL_SECONDS=90 (playwright.config.ts), and
// before each test every `rl:*` key is flushed. Each test also drops the fixture AoRs from usrloc (bindings of closed
// contexts would otherwise linger for up to 300 s) and puts devother back to ACTIVE (scenario 15 may have aborted).
import { expect, test, type Page } from '@playwright/test';
import {
  AUTH_API_URL,
  DISABLED_TEXT,
  E2E_SIP_TTL_SECONDS,
  FIXTURE_AORS,
  LOGIN_ERROR_TEXT,
  WEB_URL,
  assertAuthPrerequisites,
  callEvents,
  captureCredentials,
  devPhone,
  dial,
  dialEstablished,
  fixtureEmail,
  fixturePassword,
  hangupAndWait,
  inOrder,
  loginError,
  logout,
  openApp,
  openPhoneApp,
  refreshCookie,
  refreshWithCookie,
  sipRegisterProbe,
  status,
  submitLogin,
} from './support/app.js';
import { WEB_PROD_URL, energyDelta, expectRelayedOpusAudio } from './support/phone.js';
import {
  cdrsSince,
  expectNoLeftovers,
  expireSession,
  flushRateLimits,
  flushTestRevocations,
  fsChannels,
  kamUlDump,
  kamUlRm,
  redisGet,
  restartFreeswitch,
  setTenantStatus,
  ulHasAor,
  waitFor,
} from './support/stack.js';

test.beforeEach(async ({ request }) => {
  await flushRateLimits();
  await flushTestRevocations();
  await setTenantStatus('devother', 'ACTIVE');
  for (const aor of FIXTURE_AORS) await kamUlRm(aor);
  await assertAuthPrerequisites(request);
});

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) return;
  await expectNoLeftovers(30_000);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date(Date.now() - 1_000).toISOString();

/** Records every URL a page navigates to (main frame), so a test can prove it never passed through /login. */
function navigations(page: Page): string[] {
  const seen: string[] = [];
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) seen.push(new URL(f.url()).pathname);
  });
  return seen;
}

/** Statuses of every /auth/refresh response in the context, in arrival order. */
function refreshStatuses(page: Page): number[] {
  const seen: number[] = [];
  page.context().on('response', (r) => {
    if (r.url() === `${AUTH_API_URL}/auth/refresh`) seen.push(r.status());
  });
  return seen;
}

test('1. Log in as devtest-1001: /phone is registered with the real credentials endpoint, and ul.dump lists devtest-1001', async ({
  context,
}) => {
  const credentialUrls: string[] = [];
  context.on('request', (r) => {
    if (r.url().includes('/telephony/credentials')) credentialUrls.push(r.url());
  });
  const { page } = await openPhoneApp(context, 'devtest', '1001');

  await expect(status(page)).toHaveText('registered');
  await expect(page.getByTestId('user-role')).toHaveText('AGENT');
  await expect(page.getByTestId('realtime')).toHaveText('connected');
  expect(credentialUrls.length, 'credentials fetched').toBeGreaterThan(0);
  expect(
    credentialUrls.every((u) => u === `${AUTH_API_URL}/telephony/credentials`),
    'never the dev issuer',
  ).toBe(true);
  const dump = await waitFor('usrloc entry', kamUlDump, (d) => ulHasAor(d, 'devtest-1001'), 10_000);
  expect(ulHasAor(dump, 'devtest-1001')).toBe(true);
});

test('2. Wrong password: generic error, and no cookie is set', async ({ context, page }) => {
  await page.goto('/login');
  const wrong = await submitLogin(page, fixtureEmail('devtest', '1001'), `${fixturePassword()}-wrong`);
  expect(wrong.status()).toBe(401);
  expect(await wrong.json()).toEqual({ error: 'invalid_credentials' });
  await expect(loginError(page)).toHaveText(LOGIN_ERROR_TEXT);
  await expect(page).toHaveURL((u) => u.pathname === '/login');
  expect(await refreshCookie(context), 'azid_rt cookie after a failed login').toBeUndefined();

  // No enumeration (D13): an unknown email gets the same response and the same message.
  const unknown = await submitLogin(page, 'nobody-e2e@example.invalid', 'whatever-password');
  expect(unknown.status()).toBe(401);
  expect(await unknown.text()).toBe(JSON.stringify({ error: 'invalid_credentials' }));
  await expect(loginError(page)).toHaveText(LOGIN_ERROR_TEXT);
  expect(await refreshCookie(context)).toBeUndefined();
});

test('3. Unauthenticated /phone goes to /login?next=/phone, then back to /phone after login', async ({ page }) => {
  await page.goto('/phone');
  await expect(page).toHaveURL((u) => u.pathname === '/login' && u.searchParams.get('next') === '/phone');
  const res = await submitLogin(page, fixtureEmail('devtest', '1001'), fixturePassword());
  expect(res.status()).toBe(200);
  await expect(page).toHaveURL((u) => u.pathname === '/phone');
  await expect(status(page)).toHaveText('registered', { timeout: 20_000 });
});

test('4. Reload keeps the session (silent refresh) and re-registers', async ({ context }) => {
  const { page } = await openPhoneApp(context, 'devtest', '1001');
  const refreshes = refreshStatuses(page);
  const nav = navigations(page);

  await page.reload();
  await expect(page).toHaveURL((u) => u.pathname === '/phone');
  await expect(status(page)).toHaveText('registered', { timeout: 20_000 });
  expect(nav, 'never went through /login').not.toContain('/login');
  expect(refreshes, 'silent refresh on mount').toContain(200);
  expect(await devPhone<number>(page, 'registrations'), 're-registered after the reload').toBeGreaterThan(0);
});

test('5. Two tabs refresh at the same moment: neither is logged out', async ({ context }) => {
  const { page: a } = await openPhoneApp(context, 'devtest', '1001');
  const b = await context.newPage();
  await b.goto('/phone');
  await expect(status(b)).toHaveText('registered', { timeout: 20_000 });

  const refreshes = refreshStatuses(a);
  const navA = navigations(a);
  const navB = navigations(b);
  await Promise.all([a.reload(), b.reload()]);

  for (const p of [a, b]) {
    await expect(p).toHaveURL((u) => u.pathname === '/phone');
    await expect(status(p)).toHaveText('registered', { timeout: 20_000 });
    await expect(p.getByTestId('realtime')).toHaveText('connected');
  }
  // navigator.locks serializes the refresh; a 409 refresh_race may happen and is retried once (D10). A 401 would mean
  // the race was treated as reuse and the whole session was revoked.
  expect(
    refreshes.filter((s) => s === 401),
    `refresh statuses ${JSON.stringify(refreshes)}`,
  ).toEqual([]);
  expect(refreshes.filter((s) => s === 200).length, 'each tab ends with a token').toBeGreaterThanOrEqual(2);

  await a.waitForTimeout(5_000);
  expect([...navA, ...navB]).not.toContain('/login');
  // The session survived: one more reload still lands on /phone.
  await a.reload();
  await expect(a).toHaveURL((u) => u.pathname === '/phone');
  await expect(status(a)).toHaveText('registered', { timeout: 20_000 });
});

test('6. Call 9196: real audio, realtime started -> answered -> hungup in order, and a devtest ANSWERED CDR with billsec >= 5', async ({
  context,
}) => {
  const since = nowIso();
  const { page } = await openPhoneApp(context, 'devtest', '1001');
  await expect(page.getByTestId('realtime')).toHaveText('connected');

  await dialEstablished(page, '9196');
  await page.waitForTimeout(6_000);
  await expectRelayedOpusAudio(page, { packets: 200, energy: 0.01 });
  await hangupAndWait(page);

  const events = await waitFor(
    'call.started, call.answered, call.hungup in the realtime list',
    () => callEvents(page),
    (e) =>
      inOrder(
        e.map((x) => x.type),
        ['call.started', 'call.answered', 'call.hungup'],
      ),
    15_000,
  );
  const callIds = new Set(events.filter((e) => e.leg === 'A').map((e) => e.callId));
  expect(callIds.size, 'one A-leg call in the list').toBe(1);

  const cdrs = await waitFor(
    'CDR row',
    () => cdrsSince(since),
    (r) => r.some((c) => c.destination_number === '9196'),
    15_000,
  );
  const row = cdrs.find((c) => c.destination_number === '9196')!;
  expect(row.tenant_slug).toBe('devtest');
  expect(row.sip_user).toBe('devtest-1001');
  expect(row.leg).toBe('A');
  expect(row.disposition).toBe('ANSWERED');
  expect(row.billsec).toBeGreaterThanOrEqual(5);
  expect(callIds.has(row.call_id), 'the realtime callId is the CDR call_id').toBe(true);
});

test('7. 1001 <-> 1002 in two contexts: two CDR legs share one call_id, and a devother agent sees no events', async ({ browser }) => {
  const since = nowIso();
  const [ctxA, ctxB, ctxX] = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  try {
    const { page: a } = await openPhoneApp(ctxA, 'devtest', '1001');
    const { page: b } = await openPhoneApp(ctxB, 'devtest', '1002', { autoAnswer: true });
    const { page: x } = await openPhoneApp(ctxX, 'devother', '1001');
    for (const p of [a, b, x]) await expect(p.getByTestId('realtime')).toHaveText('connected');

    await dialEstablished(a, '1002');
    await expect(status(b)).toHaveText('established');
    await a.waitForTimeout(4_000);
    for (const p of [a, b]) await expectRelayedOpusAudio(p, { packets: 100, energy: 0.01 });
    await hangupAndWait(a);
    await expect(status(b)).toHaveText('terminated');

    const legs = await waitFor(
      'two devtest CDR legs',
      () => cdrsSince(since),
      (r) => r.filter((c) => c.tenant_slug === 'devtest').length >= 2,
      15_000,
    );
    const devtest = legs.filter((c) => c.tenant_slug === 'devtest');
    expect(devtest).toHaveLength(2);
    expect(new Set(devtest.map((c) => c.call_id)).size, 'one shared call_id').toBe(1);
    expect(devtest.map((c) => c.leg).sort()).toEqual(['A', 'B']);
    expect(devtest.find((c) => c.leg === 'A')!.sip_user).toBe('devtest-1001');
    expect(devtest.find((c) => c.leg === 'B')!.sip_user).toBe('devtest-1002');
    expect(
      legs.filter((c) => c.tenant_slug === 'devother'),
      'no CDR in devother',
    ).toEqual([]);

    await waitFor(
      'B-leg events reach devtest-1002',
      () => callEvents(b),
      (e) => e.some((x) => x.type === 'call.hungup'),
      10_000,
    );
    expect(await callEvents(a)).not.toEqual([]);
    await x.waitForTimeout(3_000);
    expect(await callEvents(x), 'devother agent realtime list').toEqual([]);
  } finally {
    await Promise.all([ctxA.close(), ctxB.close(), ctxX.close()]);
  }
});

test('8. Revoked during call: audio keeps flowing, the next re-REGISTER gets 403 and re-fetches, logout removes the binding, 1002 -> 1001 gets 480', async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const [ctxA, ctxB, ctxC] = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  try {
    const { page: a } = await openPhoneApp(ctxA, 'devtest', '1001', { expires: 60 });
    await dialEstablished(a, '9196');
    await a.waitForTimeout(3_000);
    const fetchesBefore = await devPhone<number>(a, 'credentialFetches');

    // Context B logs in and out as the same user: logout revokes devtest-1001's SIP credentials (F5 cutoff).
    const { page: b } = await openPhoneApp(ctxB, 'devtest', '1001');
    const revokedAt = Math.floor(Date.now() / 1000);
    await logout(b);
    const cutoff = Number(await redisGet('revoked:devtest-1001'));
    expect(cutoff, 'revoked:devtest-1001 cutoff = now + TTL').toBeGreaterThanOrEqual(revokedAt + E2E_SIP_TTL_SECONDS - 5);
    expect(cutoff).toBeLessThanOrEqual(revokedAt + E2E_SIP_TTL_SECONDS + 15);

    // In-dialog traffic is never revocation-checked: A's call carries on.
    const d = await energyDelta(a, 10_000);
    expect(d.packets, 'packets over 10 s after the revoke').toBeGreaterThan(400);
    expect(d.energy, 'echo energy over 10 s after the revoke').toBeGreaterThan(0.01);
    await expect(status(a)).toHaveText('established');
    expect(await fsChannels()).toHaveLength(1);

    // A's next re-REGISTER (<= 60 s) is refused with 403; A re-fetches credentials once and registers again.
    const codes = await waitFor(
      'A: REGISTER 403 followed by a 200',
      () => devPhone<number[]>(a, 'registerStatusCodes'),
      (c) => c.lastIndexOf(200) > c.indexOf(403) && c.includes(403),
      90_000,
      1_000,
    );
    expect(codes).toContain(403);
    expect(await devPhone<number>(a, 'credentialFetches')).toBeGreaterThan(fetchesBefore);
    const username = await devPhone<string>(a, 'sipUsername');
    expect(Number(username.split(':')[0]), 'new credential expires after the cutoff').toBeGreaterThan(cutoff);

    await hangupAndWait(a);
    await expect(status(a)).toHaveText('registered');

    // A logs out: Softphone.unregister() runs first, so the binding is gone at once.
    await logout(a);
    await waitFor('devtest-1001 binding removed', kamUlDump, (dump) => !ulHasAor(dump, 'devtest-1001'), 5_000);

    const { page: c } = await openPhoneApp(ctxC, 'devtest', '1002');
    await dial(c, '1001');
    await expect(status(c)).toHaveText('failed', { timeout: 20_000 });
    expect(await devPhone<number | undefined>(c, 'lastCallStatusCode')).toBe(480);
  } finally {
    await Promise.all([ctxA.close(), ctxB.close(), ctxC.close()]);
  }
});

test('9. Credential refresh: registrations continue past 180 s with no failure, and a 9196 call spanning a refresh stays established', async ({
  context,
}) => {
  test.setTimeout(330_000);
  const { page } = await openPhoneApp(context, 'devtest', '1001', { expires: 60 });
  const t0 = Date.now();
  const firstUser = await devPhone<string>(page, 'sipUsername');
  const firstExpiry = Number(firstUser.split(':')[0]);
  expect(
    firstExpiry - Math.floor(t0 / 1000),
    'E2E SIP TTL is 90 s. If not: reuseExistingServer attached to an API on 4000 started without SIP_CREDENTIAL_TTL_SECONDS=90',
  ).toBeLessThanOrEqual(E2E_SIP_TTL_SECONDS + 5);

  // Start a call shortly before the first refresh (80 % of 90 s = 72 s) and keep it up across it.
  await page.waitForTimeout(Math.max(0, t0 + 55_000 - Date.now()));
  await dialEstablished(page, '9196');
  await page.waitForTimeout(Math.max(0, t0 + 80_000 - Date.now()));
  expect(await devPhone<number>(page, 'credentialFetches'), 'refreshed during the call').toBeGreaterThanOrEqual(2);
  await expect(status(page)).toHaveText('established');
  const d = await energyDelta(page, 4_000);
  expect(d.energy, 'echo energy after the refresh').toBeGreaterThan(0.01);
  expect((await fsChannels()).length, 'still one FS channel (no re-INVITE teardown)').toBe(1);
  await hangupAndWait(page);

  await page.waitForTimeout(Math.max(0, t0 + 190_000 - Date.now()));
  const codes = await devPhone<number[]>(page, 'registerStatusCodes');
  expect(
    codes.filter((c) => c !== 200),
    `REGISTER finals ${JSON.stringify(codes)}`,
  ).toEqual([]);
  expect(codes.length, 'initial REGISTER plus re-REGISTERs every ~60 s').toBeGreaterThanOrEqual(3);
  expect(await devPhone<number>(page, 'credentialFetches')).toBeGreaterThanOrEqual(3);
  const lastExpiry = Number((await devPhone<string>(page, 'sipUsername')).split(':')[0]);
  expect(lastExpiry, 'credential rotated').toBeGreaterThan(firstExpiry);
  await expect(status(page)).toHaveText('registered');
});

test('10. Refresh reuse: an old cookie replayed after 11 s gets 401, the page lands on /login, the old SIP credential gets 403', async ({
  context,
  playwright,
}) => {
  test.setTimeout(120_000);
  const { page } = await openPhoneApp(context, 'devtest', '1001');
  const creds = captureCredentials(page);
  const first = await refreshCookie(context);
  expect(first, 'refresh cookie after login').toBeDefined();

  await page.reload(); // silent refresh rotates the cookie
  await expect(status(page)).toHaveText('registered', { timeout: 20_000 });
  const second = await refreshCookie(context);
  expect(second !== undefined && second !== first, 'cookie rotated on refresh').toBe(true);
  await waitFor(
    'credentials captured',
    async () => creds.length,
    (n) => n > 0,
    10_000,
  );
  const sip = creds[creds.length - 1]!.sip;

  await page.waitForTimeout(11_000);
  const attacker = await playwright.request.newContext();
  try {
    const replay = await refreshWithCookie(attacker, first!);
    expect(replay.status(), 'replayed rotated cookie').toBe(401);
    // The reuse revoked the whole session: the newest cookie is dead too.
    const newest = await refreshWithCookie(attacker, second!);
    expect(newest.status(), 'newest cookie after reuse').toBe(401);
  } finally {
    await attacker.dispose();
  }

  await expect(page, 'session.revoked sends the open page to /login').toHaveURL((u) => u.pathname === '/login', { timeout: 15_000 });
  const statuses = await sipRegisterProbe(sip.username, sip.password);
  expect(statuses.at(-1), `REGISTER finals ${JSON.stringify(statuses)}`).toBe(403);
});

test('11. CSP: nonce CSP without unsafe-inline in script-src (prod build), all headers present, zero violations in the scenario 6 flow', async ({
  context,
  request,
}) => {
  // Production build.
  const prod1 = await request.get(`${WEB_PROD_URL}/login`, { failOnStatusCode: false });
  expect(prod1.status()).toBe(200);
  const h = prod1.headers();
  const csp = h['content-security-policy'] ?? '';
  const directives = new Map(
    csp
      .split(';')
      .map((d) => d.trim().split(/\s+/))
      .filter((p) => p[0])
      .map((p) => [p[0]!, p.slice(1)] as const),
  );
  const scriptSrc = directives.get('script-src') ?? [];
  const nonce = scriptSrc.find((s) => /^'nonce-[A-Za-z0-9+/=_-]{16,}'$/.test(s));
  expect(nonce, `script-src has a nonce: ${csp}`).toBeDefined();
  expect(scriptSrc).toContain("'strict-dynamic'");
  expect(scriptSrc).not.toContain("'unsafe-inline'");
  expect(scriptSrc, 'unsafe-eval only under next dev').not.toContain("'unsafe-eval'");
  expect(directives.get('default-src')).toEqual(["'self'"]);
  expect(directives.get('object-src')).toEqual(["'none'"]);
  expect(directives.get('base-uri')).toEqual(["'none'"]);
  expect(directives.get('frame-ancestors')).toEqual(["'none'"]);
  expect(directives.get('form-action')).toEqual(["'self'"]);
  expect(directives.get('connect-src') ?? []).toEqual(
    expect.arrayContaining(["'self'", AUTH_API_URL, 'ws://localhost:4000', 'wss://localhost:7443']),
  );
  expect(directives.get('media-src') ?? []).toEqual(expect.arrayContaining(["'self'", 'blob:']));
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(h['referrer-policy']).toBe('no-referrer');
  expect(h['permissions-policy']).toBe('microphone=(self), camera=(), geolocation=()');
  expect(h['x-frame-options']).toBe('DENY');
  expect(h['cross-origin-opener-policy']).toBe('same-origin');
  expect(h['strict-transport-security'], 'HSTS in production').toBeDefined();
  // The nonce is per request and is what the page's scripts carry.
  const html = await prod1.text();
  const n = nonce!.slice("'nonce-".length, -1);
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  expect(scripts.length).toBeGreaterThan(0);
  for (const s of scripts) expect(s, 'every <script> carries the nonce').toContain(`nonce="${n}"`);
  const prod2 = await request.get(`${WEB_PROD_URL}/login`);
  expect(prod2.headers()['content-security-policy']).not.toContain(nonce!);

  // Dev server: the header is there too (with 'unsafe-eval' allowed), and no HSTS.
  const dev = await request.get(`${WEB_URL}/login`);
  expect(dev.headers()['content-security-policy'] ?? '').toMatch(/script-src[^;]*'nonce-/);
  expect(dev.headers()['strict-transport-security'], 'no HSTS outside production').toBeUndefined();

  // Zero securitypolicyviolation events over the scenario 6 flow (login, register, realtime, 9196 call).
  await context.addInitScript(() => {
    const w = window as unknown as { __cspViolations: string[] };
    w.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => w.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  const consoleCsp: string[] = [];
  context.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) consoleCsp.push(m.text());
  });
  const { page } = await openPhoneApp(context, 'devtest', '1001');
  await expect(page.getByTestId('realtime')).toHaveText('connected');
  await dialEstablished(page, '9196');
  await page.waitForTimeout(3_000);
  await expectRelayedOpusAudio(page, { packets: 50, energy: 0.001 });
  await hangupAndWait(page);
  expect(await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations)).toEqual([]);
  expect(consoleCsp).toEqual([]);
});

test('12. Prod build (no flag): /dev/call 404, /login 200, __azidPhone undefined', async ({ request, page }) => {
  expect((await request.get(`${WEB_PROD_URL}/dev/call`, { failOnStatusCode: false })).status()).toBe(404);
  expect((await request.get(`${WEB_PROD_URL}/login`, { failOnStatusCode: false })).status()).toBe(200);
  for (const p of ['/login', '/phone?expires=60']) {
    await page.goto(`${WEB_PROD_URL}${p}`);
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => typeof (window as unknown as { __azidPhone?: unknown }).__azidPhone), p).toBe('undefined');
  }
});

test('14. ESL reconnect: restart FS, /health esl "up" within 35 s, then a new 9196 call writes a CDR', async ({ context, request }) => {
  test.setTimeout(600_000);
  const health = async () => (await (await request.get(`${AUTH_API_URL}/health`, { failOnStatusCode: false })).json()) as { esl?: string };
  expect((await health()).esl, '/health esl before the restart').toBe('up');
  const { page } = await openPhoneApp(context, 'devtest', '1001');

  await restartFreeswitch();
  const restartedAt = Date.now();
  await waitFor('/health esl up', health, (b) => b.esl === 'up', Math.max(1_000, restartedAt + 35_000 - Date.now()), 1_000);
  const since = nowIso();

  // Kamailio's dispatcher may need a probe cycle to mark FS up again: retry the call a few times.
  await waitFor(
    '9196 established after the FS restart',
    async () => {
      const now = await status(page).textContent();
      if (now === 'calling' || now === 'established') return now;
      await dial(page, '9196');
      await page.waitForTimeout(5_000);
      return status(page).textContent();
    },
    (s) => s === 'established',
    90_000,
    1_000,
  );
  await page.waitForTimeout(5_000);
  await hangupAndWait(page);
  const rows = await waitFor(
    'CDR after the reconnect',
    () => cdrsSince(since),
    (r) => r.some((c) => c.destination_number === '9196'),
    15_000,
  );
  expect(rows.find((c) => c.destination_number === '9196')!.disposition).toBe('ANSWERED');
});

test('15. Suspended tenant: login shows the disabled message, and an existing session refresh lands on /login', async ({ browser }) => {
  const [ctxX, ctxY] = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const { page: x } = await openPhoneApp(ctxX, 'devother', '1001');
    await setTenantStatus('devother', 'SUSPENDED');

    const y = await ctxY.newPage();
    await y.goto('/login');
    const res = await submitLogin(y, fixtureEmail('devother', '1002'), fixturePassword());
    expect(res.status()).toBe(403);
    expect(await res.json()).toEqual({ error: 'account_disabled' });
    await expect(loginError(y)).toHaveText(DISABLED_TEXT);
    expect(await refreshCookie(ctxY)).toBeUndefined();

    await x.reload();
    await expect(x).toHaveURL((u) => u.pathname === '/login', { timeout: 15_000 });
  } finally {
    await setTenantStatus('devother', 'ACTIVE');
    await Promise.all([ctxX.close(), ctxY.close()]);
  }
});

test('16. Session expiry: past its absolute expiry the reload lands on /login and the old access token gets 401 on credentials', async ({
  context,
  request,
}) => {
  const { page, accessToken, sid } = await openPhoneApp(context, 'devtest', '1001');
  const ok = await request.get(`${AUTH_API_URL}/telephony/credentials`, { headers: { authorization: `Bearer ${accessToken}` } });
  expect(ok.status(), 'live session').toBe(200);

  await expireSession(sid);
  await page.reload();
  await expect(page).toHaveURL((u) => u.pathname === '/login' && u.searchParams.get('next') === '/phone', { timeout: 15_000 });
  const dead = await request.get(`${AUTH_API_URL}/telephony/credentials`, {
    headers: { authorization: `Bearer ${accessToken}` },
    failOnStatusCode: false,
  });
  expect(dead.status(), 'live-session check on a still-unexpired access token').toBe(401);
});

test('17. Logout stops the phone at once; logging straight back in registers immediately (F5 cutoff)', async ({ context }) => {
  const { page } = await openPhoneApp(context, 'devtest', '1001', { expires: 60 });
  await waitFor('binding present', kamUlDump, (d) => ulHasAor(d, 'devtest-1001'), 10_000);

  const loggedOutAt = Math.floor(Date.now() / 1000);
  await logout(page);
  await waitFor('binding removed within 5 s', kamUlDump, (d) => !ulHasAor(d, 'devtest-1001'), 5_000);
  const cutoff = Number(await redisGet('revoked:devtest-1001'));
  expect(cutoff).toBeGreaterThanOrEqual(loggedOutAt + E2E_SIP_TTL_SECONDS - 5);
  expect(await refreshCookie(context), 'cookie cleared on logout').toBeUndefined();

  // Same second if possible: D2 issues expiry = max(now + ttl, cutoff + 1), so the new credential beats the cutoff.
  await openApp(context, 'devtest', '1001', '/phone?expires=60', page);
  await expect(status(page)).toHaveText('registered', { timeout: 15_000 });
  const codes = await devPhone<number[]>(page, 'registerStatusCodes');
  expect(codes, 'no 403 on the fresh login').toEqual([200]);
  expect(Number((await devPhone<string>(page, 'sipUsername')).split(':')[0])).toBeGreaterThan(cutoff);
});

test('18. RBAC on pages: a Supervisor without an Extension gets no phone but sees tenant call events; agents see only their own', async ({
  browser,
}) => {
  const [ctxA, ctxB, ctxS, ctxO] = await Promise.all([
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
  ]);
  try {
    const credStatuses: number[] = [];
    ctxS.on('response', (r) => {
      if (r.url() === `${AUTH_API_URL}/telephony/credentials`) credStatuses.push(r.status());
    });
    const { page: s } = await openApp(ctxS, 'devtest', 'sup');
    await expect(s.getByTestId('user-role')).toHaveText('SUPERVISOR');
    await expect(s.getByTestId('phone-unavailable')).toBeVisible();
    await expect(status(s)).toHaveText('idle');
    expect(credStatuses, 'credentials answer 404 no_extension').toEqual([404]);
    const { page: o } = await openApp(ctxO, 'devother', 'sup');
    await expect(o.getByTestId('user-role')).toHaveText('SUPERVISOR');

    const { page: a } = await openPhoneApp(ctxA, 'devtest', '1001');
    const { page: b } = await openPhoneApp(ctxB, 'devtest', '1002');
    for (const p of [a, b, s, o]) await expect(p.getByTestId('realtime')).toHaveText('connected');

    await dialEstablished(a, '9196');
    await a.waitForTimeout(2_000);
    await hangupAndWait(a);

    await waitFor(
      'devtest supervisor sees the call',
      () => callEvents(s),
      (e) => e.some((x) => x.type === 'call.hungup'),
      10_000,
    );
    await b.waitForTimeout(3_000);
    expect(await callEvents(b), 'another agent of the same tenant').toEqual([]);
    expect(await callEvents(o), 'a supervisor of another tenant').toEqual([]);
  } finally {
    await Promise.all([ctxA.close(), ctxB.close(), ctxS.close(), ctxO.close()]);
  }
});
