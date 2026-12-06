// Spec 21 §17 — no-microphone fallback. Runs only in the `chromium-no-mic` project (playwright.config.ts): Chromium
// WITHOUT --use-fake-device-for-media-stream, so there is no input device and getUserMedia fails with NotFoundError.
// The Softphone must still place the call receive-only (a=recvonly) and report micState "unavailable".
import { expect, test } from '@playwright/test';
import { FIXTURE_AORS, assertAuthPrerequisites, dialEstablished, hangupAndWait, openPhoneApp } from './support/app.js';
import { getStats } from './support/phone.js';
import { expectNoLeftovers, flushRateLimits, kamUlRm, setTenantStatus } from './support/stack.js';

test.beforeEach(async ({ request }) => {
  await flushRateLimits();
  await setTenantStatus('devother', 'ACTIVE');
  for (const aor of FIXTURE_AORS) await kamUlRm(aor);
  await assertAuthPrerequisites(request);
});

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) return;
  await expectNoLeftovers(30_000);
});

test('§17. No microphone: 9197 reaches established receive-only, micState "unavailable", and the tone is heard', async ({ context }) => {
  const { page } = await openPhoneApp(context, 'devtest', '1001');

  // Precondition: this browser really has no audio input. A developer PC with a real microphone cannot exercise
  // NotFoundError; that is a skip locally, never in CI (the runner has no audio device).
  const inputs = await page.evaluate(
    async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput').length,
  );
  if (inputs > 0) {
    if (process.env.CI) throw new Error(`the no-mic project sees ${inputs} audio input(s); the scenario cannot run`);
    test.skip(true, `host has ${inputs} real audio input(s): §17 needs a machine without a microphone (runs in CI)`);
  }

  await dialEstablished(page, '9197');
  await page.waitForTimeout(4_000);
  const stats = (await getStats(page)) as Awaited<ReturnType<typeof getStats>> & { micState?: string };
  expect(stats.micState, 'getStats().micState').toBe('unavailable');
  expect(stats.totalAudioEnergy, 'inbound tone energy').toBeGreaterThan(0.01);
  expect(stats.packetsSent ?? 0, 'receive-only: nothing sent').toBe(0);
  await expect(page.getByTestId('mic-state')).toHaveText('unavailable');

  await hangupAndWait(page);
});
