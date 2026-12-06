// Sprint 5 Playwright E2E, with real calls through Kamailio, FreeSWITCH, the outbound ESL server and Garage:
//   1. number -> menu -> digit 1 -> ring group -> answered with audio -> wrap-up countdown -> Done
//   2. number -> menu -> digit 2 -> voicemail: live notification, playable audio; the recorded call is playable too
//   3. another tenant's number is not reachable
//   4. /routing as Admin, Supervisor and Agent
import { expect, test, type Page } from '@playwright/test';
import { FIXTURE_AORS, devPhone, dial, hangupAndWait, openApp, openPhoneApp, status } from './support/app.js';
import { expectRelayedOpusAudio } from './support/phone.js';
import { expectNoLeftovers, flushRateLimits, flushTestRevocations, kamUlRm, setTenantStatus } from './support/stack.js';

const statusSelect = (p: Page) => p.getByTestId('agent-status-select');

test.beforeEach(async () => {
  await flushRateLimits();
  await flushTestRevocations();
  await setTenantStatus('devtest', 'ACTIVE');
  await setTenantStatus('devother', 'ACTIVE');
  for (const aor of FIXTURE_AORS) await kamUlRm(aor);
});

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) return;
  await expectNoLeftovers(30_000);
});

/** Dials the dev number, waits until the menu answered, and lets its prompt finish before pressing. */
async function callMenu(page: Page, digit: '1' | '2'): Promise<void> {
  await dial(page, '9001');
  await expect(status(page)).toHaveText('established', { timeout: 20_000 });
  await page.waitForTimeout(2_000);
  await page.getByTestId(`dialpad-${digit}`).click();
}

test('S5-1. menu digit 1 rings the group, audio flows, and the agent gets a wrap-up countdown', async ({ browser }) => {
  const [ctxA, ctxB] = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const { page: a } = await openPhoneApp(ctxA, 'devtest', '1001');
    const { page: b } = await openPhoneApp(ctxB, 'devtest', '1002');
    await statusSelect(b).selectOption('BREAK');
    await statusSelect(b).selectOption('ONLINE');

    await callMenu(a, '1');
    await expect(status(b)).toHaveText('calling', { timeout: 15_000 });
    // The caller belongs to the group too, but is on a call: never rung.
    expect(await devPhone<number>(a, 'invitesReceived')).toBe(0);
    await b.getByTestId('answer').click();
    await expect(status(b)).toHaveText('established', { timeout: 15_000 });
    await b.waitForTimeout(3_000);
    await expectRelayedOpusAudio(a, { packets: 100, energy: 0.01 });
    await expectRelayedOpusAudio(b, { packets: 50, energy: 0.01 });

    await hangupAndWait(a);
    await expect(status(b)).not.toHaveText('established', { timeout: 15_000 });
    await expect(statusSelect(b)).toHaveValue('WRAP_UP', { timeout: 10_000 });
    await expect(b.getByTestId('acw-timer')).toContainText(/\ds/);
    await b.getByTestId('acw-timer').getByRole('button', { name: 'Done' }).click();
    await expect(statusSelect(b)).toHaveValue('ONLINE');
    await expect(b.getByTestId('acw-timer')).toHaveCount(0);
  } finally {
    await Promise.all([ctxA.close(), ctxB.close()]);
  }
});

test('S5-1b. the agent blind-transfers an inbound call: the caller stays connected to the new target', async ({ browser }) => {
  const [ctxA, ctxB] = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const { page: a } = await openPhoneApp(ctxA, 'devtest', '1001');
    const { page: b } = await openPhoneApp(ctxB, 'devtest', '1002');
    await statusSelect(b).selectOption('BREAK');
    await statusSelect(b).selectOption('ONLINE');
    await callMenu(a, '1');
    await expect(status(b)).toHaveText('calling', { timeout: 15_000 });
    await b.getByTestId('answer').click();
    await expect(status(b)).toHaveText('established', { timeout: 15_000 });
    await b.waitForTimeout(1_500);

    await b.getByTestId('transfer-target').fill('9197');
    await b.getByTestId('transfer-blind').click();
    await expect(status(b)).not.toHaveText('established', { timeout: 15_000 });
    await a.waitForTimeout(8_000); // longer than any socket timeout that could end the call
    await expect(status(a)).toHaveText('established');
    await expectRelayedOpusAudio(a, { packets: 300, energy: 0.01 });
    await hangupAndWait(a);
  } finally {
    await Promise.all([ctxA.close(), ctxB.close()]);
  }
});

test('S5-2. voicemail and call recording are stored and play back', async ({ browser }) => {
  const [ctxA, ctxSup, ctxAdmin] = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  try {
    const { page: admin } = await openApp(ctxAdmin, 'devtest', 'admin', '/routing');
    const record = admin.getByTestId('flow-card').first().getByLabel('Record calls');
    await expect(record).toBeEnabled();
    await record.click();
    await expect(record).toBeChecked();

    const { page: sup } = await openApp(ctxSup, 'devtest', 'sup', '/voicemail');
    await expect(sup.getByTestId('voicemail-list')).toBeVisible();
    const rows = sup.getByTestId('voicemail-row');
    // The list shows a "Loading voicemail…" row until the first answer arrives: take the baseline only after it.
    await expect(sup.getByText('Loading voicemail…')).toHaveCount(0);
    const before = await rows.count();

    const { page: a } = await openPhoneApp(ctxA, 'devtest', '1001');
    await callMenu(a, '2');
    await a.waitForTimeout(6_000);
    await hangupAndWait(a);

    // Arrives over /realtime, without a reload.
    await expect(rows).toHaveCount(before + 1, { timeout: 20_000 });
    const row = rows.first();
    await expect(row).toContainText('devtest-1001');
    await expect(row).toHaveAttribute('data-listened', 'false');
    const playable = async (r: typeof row) => {
      const [res] = await Promise.all([
        sup.waitForResponse((x) => x.url().endsWith('/audio') && x.request().method() === 'GET'),
        r.getByRole('button', { name: 'Play' }).click(),
      ]);
      expect(res.status()).toBe(200);
      const audio = r.getByTestId('audio-player');
      await expect(audio).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.duration), { timeout: 10_000 }).toBeGreaterThan(2);
      // Not just a valid file: the caller's (fake device) beeps must be in it. 16-bit PCM after the 44-byte header; the
      // page itself can't decode it (the CSP rightly blocks fetch(blob:)).
      const wav = await res.body();
      expect(wav.subarray(0, 4).toString()).toBe('RIFF');
      let peak = 0;
      for (let i = 44; i + 1 < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)) / 32768);
      return peak;
    };
    expect(await playable(row)).toBeGreaterThan(0.01);
    await expect(row).toHaveAttribute('data-listened', 'true');

    await sup.waitForTimeout(6_000); // the recording is finalized after the hangup
    await sup.reload();
    const rec = sup.getByTestId('recording-row').first();
    await expect(rec).toContainText('9001');
    expect(await playable(rec)).toBeGreaterThan(0.01);
  } finally {
    const page = ctxAdmin.pages()[0];
    if (page) {
      const record = page.getByTestId('flow-card').first().getByLabel('Record calls');
      if (await record.isChecked().catch(() => false)) {
        await record.click();
        await expect(record).not.toBeChecked();
      }
    }
    await Promise.all([ctxA.close(), ctxSup.close(), ctxAdmin.close()]);
  }
});

test("S5-3. another tenant's number is not reachable", async ({ browser }) => {
  const ctx = await browser.newContext();
  try {
    const { page } = await openPhoneApp(ctx, 'devother', '1001');
    await dial(page, '9001');
    await expect(status(page)).toHaveText('failed', { timeout: 20_000 });
    expect(await devPhone<number>(page, 'lastCallStatusCode')).toBe(404);
  } finally {
    await ctx.close();
  }
});

test('S5-4. /routing: Admin edits, Supervisor reads, Agent is told it is not available', async ({ browser }) => {
  const contexts = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  try {
    const { page: admin } = await openApp(contexts[0]!, 'devtest', 'admin', '/routing');
    await expect(admin.getByTestId('number-9001')).toContainText('Dev main line');
    await expect(admin.getByTestId('flow-card').first()).toContainText('Main menu');
    const name = `E2E group ${Date.now()}`;
    await admin.getByTestId('group-name').fill(name);
    await admin.getByLabel('Dev 1001 (1001)').check();
    await admin.getByTestId('group-create').click();
    const row = admin.getByTestId('groups-list').locator('li', { hasText: name });
    await expect(row).toContainText('Dev 1001');
    await row.getByRole('button', { name: 'Delete' }).click();
    await expect(row).toHaveCount(0);
    // The seeded group is used by the flow.
    await admin.getByTestId('groups-list').locator('li', { hasText: 'Support' }).getByRole('button', { name: 'Delete' }).click();
    await expect(admin.getByTestId('routing-error')).toContainText('still uses this ring group');

    const { page: sup } = await openApp(contexts[1]!, 'devtest', 'sup', '/routing');
    await expect(sup.getByTestId('number-9001')).toBeVisible();
    await expect(sup.getByLabel('Call flow for 9001')).toBeDisabled();
    await expect(sup.getByTestId('group-create')).toHaveCount(0);

    const { page: agent } = await openApp(contexts[2]!, 'devtest', '1001', '/routing');
    await expect(agent.getByText('available to supervisors and admins')).toBeVisible();
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});
