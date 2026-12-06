// Sprint 7 Playwright E2E: the wallboard shows a real call waiting in a ring group, then answered, live.
//   1. a supervisor watches /wallboard; a caller reaches the Support group (menu 1); the count goes to 1 while it rings,
//      the agent answers, and the answered share and the activity feed update.
import { expect, test, type Page } from '@playwright/test';
import { FIXTURE_AORS, dial, hangupAndWait, openApp, openPhoneApp, status } from './support/app.js';
import { expectNoLeftovers, flushRateLimits, flushTestRevocations, kamUlRm, setTenantStatus } from './support/stack.js';

test.beforeEach(async () => {
  await flushRateLimits();
  await flushTestRevocations();
  await setTenantStatus('devtest', 'ACTIVE');
  for (const aor of FIXTURE_AORS) await kamUlRm(aor);
});

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) return;
  await expectNoLeftovers(30_000);
});

test('S7-1. a call waiting in the Support group shows on the wallboard, then as answered, with the feed', async ({ browser }) => {
  test.setTimeout(180_000);
  const [ctxSup, ctxCaller, ctxAgent] = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  try {
    const { page: sup } = await openApp(ctxSup, 'devtest', 'sup', '/wallboard');
    await expect(sup.getByTestId('card-waiting')).toBeVisible();
    const { page: agent } = await openPhoneApp(ctxAgent, 'devtest', '1002');
    await expect(agent.getByTestId('agent-status-select')).toHaveValue('ONLINE', { timeout: 15_000 });

    const { page: caller } = await openPhoneApp(ctxCaller, 'devtest', '1001');
    await dial(caller, '9001');
    await expect(status(caller)).toHaveText('established', { timeout: 20_000 });
    await caller.waitForTimeout(2_000);
    await caller.getByTestId('dialpad-1').click();

    // The agent's phone rings and the wallboard counts the call as waiting (refreshes every 5 s).
    await expect(agent.getByTestId('status')).toHaveText('calling', { timeout: 15_000 });
    await expect(sup.getByTestId('card-waiting')).toContainText('1', { timeout: 12_000 });

    await agent.getByTestId('answer').click();
    await expect(agent.getByTestId('status')).toHaveText('established', { timeout: 15_000 });
    await expect(sup.getByTestId('card-waiting')).toContainText('0', { timeout: 12_000 });
    await expect(sup.getByTestId('card-sla')).not.toContainText('—', { timeout: 12_000 });
    await expect(sup.getByTestId('feed-item').first()).toBeVisible({ timeout: 12_000 });

    await hangupAndWait(agent);
    await expect(sup.getByTestId('activity-feed')).toContainText('ended', { timeout: 12_000 });
  } finally {
    await Promise.all([ctxSup.close(), ctxCaller.close(), ctxAgent.close()]);
  }
});

export type { Page };
