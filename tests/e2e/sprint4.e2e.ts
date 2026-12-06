// Sprint 4 Playwright E2E scenarios:
//   1. Agent status sync over /realtime + persistent softphone across /phone -> /calls -> /phone + CDR table
//   2. Incoming call Reject (486), Hold/Resume on 9196, and DTMF keypad
//   3. A <-> B hold Music-on-Hold audio + Blind Transfer (A transfers B to 9196)
//   4. Admin CRUD on /team (L9 constant 202 invite oracle protection + live user suspension kickout)
import { expect, test } from '@playwright/test';
import {
  FIXTURE_AORS,
  devPhone,
  dial,
  dialEstablished,
  fixtureEmail,
  fixturePassword,
  hangupAndWait,
  openApp,
  openPhoneApp,
  status,
} from './support/app.js';
import { expectRelayedOpusAudio } from './support/phone.js';
import { expectNoLeftovers, flushRateLimits, flushTestRevocations, kamUlRm, setTenantStatus } from './support/stack.js';

test.beforeEach(async () => {
  await flushRateLimits();
  await flushTestRevocations();
  await setTenantStatus('devother', 'ACTIVE');
  for (const aor of FIXTURE_AORS) await kamUlRm(aor);
});

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) return;
  await expectNoLeftovers(30_000);
});

test('S4-1. Agent presence syncs in real time, softphone stays live across route changes, and /calls lists CDRs', async ({
  browser,
}) => {
  const [ctxA, ctxB] = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const { page: a } = await openPhoneApp(ctxA, 'devtest', '1001');
    const { page: b } = await openPhoneApp(ctxB, 'devtest', '1002');
    await expect(a.getByTestId('realtime')).toHaveText('connected');
    await expect(b.getByTestId('realtime')).toHaveText('connected');

    // Toggle Agent A status -> Agent B presence list reflects BREAK then ONLINE
    await a.getByTestId('agent-status-select').selectOption('BREAK');
    await expect(b.getByTestId('presence-list')).toContainText('BREAK', { timeout: 10_000 });
    await a.getByTestId('agent-status-select').selectOption('ONLINE');

    // Dial 9196 -> navigate away to /calls -> call stays alive in header dock -> navigate back to /phone
    await dialEstablished(a, '9196');
    await expect(a.getByTestId('call-timer')).toBeVisible();

    await a.getByRole('link', { name: 'Call History' }).click();
    await expect(a).toHaveURL((u) => u.pathname === '/calls');
    await expect(a.getByTestId('softphone-dock')).toContainText('Live');

    await a.waitForTimeout(3_000);
    await a.getByRole('link', { name: 'Phone' }).click();
    await expect(a).toHaveURL((u) => u.pathname === '/phone');
    await expect(status(a)).toHaveText('established');
    await expectRelayedOpusAudio(a, { packets: 100, energy: 0.01 });

    await hangupAndWait(a);

    // Check /calls renders the persisted CDR
    await a.getByRole('link', { name: 'Call History' }).click();
    await expect(a.getByTestId('cdr-table')).toContainText('9196', { timeout: 10_000 });
    await expect(a.getByTestId('cdr-table')).toContainText('ANSWERED');
  } finally {
    await Promise.all([ctxA.close(), ctxB.close()]);
  }
});

test('S4-2. Incoming ring Reject (486) ends caller leg cleanly; 9196 Hold/Resume and DTMF keypad work live', async ({
  browser,
}) => {
  const [ctxA, ctxB] = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const { page: a } = await openPhoneApp(ctxA, 'devtest', '1001');
    const { page: b } = await openPhoneApp(ctxB, 'devtest', '1002');

    // A calls B -> B rejects incoming call
    await dial(a, '1002');
    await expect(status(b)).toHaveText('calling', { timeout: 15_000 });
    await expect(b.getByTestId('reject')).toBeEnabled();
    await b.getByTestId('reject').click();
    await expect(status(a)).toHaveText(/failed|terminated|registered|idle/, { timeout: 15_000 });
    await expect(status(b)).toHaveText(/terminated|registered/, { timeout: 15_000 });

    // A calls 9196 -> Hold -> Resume -> DTMF 1 2 # -> Hangup
    await dialEstablished(a, '9196');
    await a.getByTestId('hold').click();
    await expect(a.getByTestId('hold-badge')).toHaveText('ON HOLD', { timeout: 10_000 });
    expect(await devPhone<boolean>(a, 'held')).toBe(true);

    await a.waitForTimeout(2_000);
    await a.getByTestId('hold').click();
    await expect(a.getByTestId('hold-badge')).toHaveCount(0, { timeout: 10_000 });
    expect(await devPhone<boolean>(a, 'held')).toBe(false);
    await a.waitForTimeout(3_000);
    await expectRelayedOpusAudio(a, { packets: 100, energy: 0.01 });

    await a.getByTestId('dialpad-1').click();
    await a.getByTestId('dialpad-2').click();
    await a.getByTestId('dialpad-hash').click();
    await expect(a.getByTestId('dtmf-log')).toHaveText('12#');

    await hangupAndWait(a);
  } finally {
    await Promise.all([ctxA.close(), ctxB.close()]);
  }
});

test('S4-3. Hold Music-on-Hold plays to remote peer and Blind Transfer bridges B directly to 9196', async ({ browser }) => {
  const [ctxA, ctxB] = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const { page: a } = await openPhoneApp(ctxA, 'devtest', '1001');
    const { page: b } = await openPhoneApp(ctxB, 'devtest', '1002', { autoAnswer: true });

    await dialEstablished(a, '1002');
    await expect(status(b)).toHaveText('established');

    // A puts B on hold -> B still receives FreeSWITCH MoH audio packets
    await a.getByTestId('hold').click();
    await expect(a.getByTestId('hold-badge')).toHaveText('ON HOLD');
    await b.waitForTimeout(2_500);
    await expectRelayedOpusAudio(b, { packets: 80, energy: 0.005 });

    // Resume, then Blind Transfer B -> 9196
    await a.getByTestId('hold').click();
    await expect(a.getByTestId('hold-badge')).toHaveCount(0);

    await a.getByTestId('transfer-target').fill('9196');
    await a.getByTestId('transfer-blind').click();

    await expect(status(a)).toHaveText(/terminated|registered|idle/, { timeout: 15_000 });
    await expect(status(b)).toHaveText('established');
    await b.waitForTimeout(2_500);
    await expectRelayedOpusAudio(b, { packets: 100, energy: 0.01 });

    await hangupAndWait(b);
  } finally {
    await Promise.all([ctxA.close(), ctxB.close()]);
  }
});

test('S4-3b. Warm (attended) transfer puts B on hold, consults 9196, and completes transfer bridging B to 9196', async ({
  browser,
}) => {
  const [ctxA, ctxB] = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const { page: a } = await openPhoneApp(ctxA, 'devtest', '1001');
    const { page: b } = await openPhoneApp(ctxB, 'devtest', '1002', { autoAnswer: true });

    await dialEstablished(a, '1002');
    await expect(status(b)).toHaveText('established');

    await a.getByTestId('transfer-target').fill('9196');
    await a.getByTestId('transfer-consult').click();
    await expect(a.getByTestId('hold-badge')).toHaveText('ON HOLD', { timeout: 10_000 });
    await expect(a.getByTestId('transfer-complete')).toBeEnabled({ timeout: 15_000 });

    await a.getByTestId('transfer-complete').click();
    await expect(status(a)).toHaveText(/terminated|registered|idle/, { timeout: 15_000 });
    await expect(status(b)).toHaveText('established');
    await b.waitForTimeout(2_500);
    await expectRelayedOpusAudio(b, { packets: 100, energy: 0.01 });

    await hangupAndWait(b);
  } finally {
    await Promise.all([ctxA.close(), ctxB.close()]);
  }
});

test('S4-4. Admin invites user on /team (constant 202 anti-oracle), created agent logs in, suspension kicks out immediately', async ({
  browser,
}) => {
  const [ctxAdmin, ctxNew] = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const { page: adminPage } = await openApp(ctxAdmin, 'devtest', 'admin', '/team');
    await expect(adminPage.getByTestId('users-table')).toContainText('devtest-1001@example.invalid');

    // Probing existing Tenant B email gets constant 202 "Invitation accepted."
    await adminPage.getByTestId('invite-email').fill(fixtureEmail('devother', '1001'));
    await adminPage.getByTestId('invite-first').fill('Cross');
    await adminPage.getByTestId('invite-last').fill('Probe');
    await adminPage.getByTestId('invite-ext').fill('1001');
    await adminPage.getByTestId('invite-submit').click();
    await expect(adminPage.getByTestId('invite-notice')).toHaveText('Invitation accepted.');

    // Creating a real user in devtest returns the identical notice and allows login + SIP registration on a fresh extension
    const uniqueSuffix = Date.now();
    const freshExt = String(4000 + (uniqueSuffix % 5000));
    const emailNew = `e2e-agent-${uniqueSuffix}@example.invalid`;
    await adminPage.getByTestId('invite-email').fill(emailNew);
    await adminPage.getByTestId('invite-first').fill('Sprint4');
    await adminPage.getByTestId('invite-last').fill('Agent');
    await adminPage.getByTestId('invite-ext').fill(freshExt);
    await adminPage.getByTestId('invite-password').fill(fixturePassword());
    await adminPage.getByTestId('invite-submit').click();
    await expect(adminPage.getByTestId('invite-notice')).toHaveText('Invitation accepted.');
    await expect(adminPage.getByTestId('users-table')).toContainText(emailNew, { timeout: 10_000 });

    const newPage = await ctxNew.newPage();
    await newPage.goto('/login?next=%2Fphone');
    await newPage.getByLabel('Email', { exact: true }).fill(emailNew);
    await newPage.getByLabel('Password', { exact: true }).fill(fixturePassword());
    await newPage.getByRole('button', { name: 'Sign in' }).click();
    await expect(newPage).toHaveURL((u) => u.pathname === '/phone');
    await expect(status(newPage)).toHaveText('registered', { timeout: 20_000 });

    // Suspend newly created agent -> open /phone tab is forced straight to /login via session.revoked
    const row = adminPage.getByTestId(`user-row-${emailNew}`);
    await row.getByRole('button', { name: 'Suspend' }).click();
    await expect(newPage).toHaveURL((u) => u.pathname === '/login', { timeout: 10_000 });
  } finally {
    await Promise.all([ctxAdmin.close(), ctxNew.close()]);
  }
});
