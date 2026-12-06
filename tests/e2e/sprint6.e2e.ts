// Sprint 6 Playwright E2E: the visual call flow designer, driven as an Admin in the browser.
//   1. create a flow, draw it (drag between steps), see the checks change, save, simulate a caller, roll back.
import { expect, test, type Page } from '@playwright/test';
import { openApp } from './support/app.js';
import { expectNoLeftovers, flushRateLimits, flushTestRevocations } from './support/stack.js';

test.beforeEach(async () => {
  await flushRateLimits();
  await flushTestRevocations();
});

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) return;
  await expectNoLeftovers(30_000);
});

/** The designer draws its steps with React Flow; a step's source dot is on its bottom edge, its target dot on its top. */
const step = (page: Page, kind: string) => page.getByTestId(`node-${kind}`);
const dot = (page: Page, kind: string, side: 'source' | 'target') => step(page, kind).locator(`.react-flow__handle.${side}`);

test('S6-1. draw a flow, see the checks, save, simulate a caller, and roll back to version 1', async ({ browser }) => {
  const ctx = await browser.newContext();
  try {
    const { page } = await openApp(ctx, 'devtest', 'admin', '/flows');
    const name = `Designer ${Date.now()}`;
    await page.getByTestId('new-flow-name').fill(name);
    await page.getByTestId('new-flow-create').click();
    await expect(page).toHaveURL(/\/flows\/[0-9a-f-]{36}$/, { timeout: 15_000 });
    await expect(page.getByTestId('flow-name')).toHaveValue(name);

    // A new flow is "Call arrives -> Hang up". Add a menu, and an unreachable one shows up in the checks.
    await page.getByTestId('palette-IVR_MENU').click();
    await expect(step(page, 'IVR_MENU')).toBeVisible();
    await expect(page.getByTestId('flow-checks')).toContainText('can never be reached');
    await expect(page.getByTestId('flow-save')).toBeDisabled();

    // Replace the direct line Call arrives -> Hang up with Call arrives -> Menu -> Hang up, by drawing.
    await page.locator('.react-flow__edge').first().click({ force: true });
    await page.keyboard.press('Delete');
    await expect(page.locator('.react-flow__edge')).toHaveCount(0);
    await dot(page, 'ENTRY', 'source').dragTo(dot(page, 'IVR_MENU', 'target'));
    // Wait for each line to exist before drawing the next one: the canvas re-fits while a step is added.
    await expect(page.locator('.react-flow__edge')).toHaveCount(1, { timeout: 10_000 });
    await dot(page, 'IVR_MENU', 'source').dragTo(dot(page, 'HANGUP', 'target'));
    await expect(page.locator('.react-flow__edge')).toHaveCount(2, { timeout: 10_000 });
    await expect(page.getByTestId('flow-checks')).toContainText('valid and can be saved', { timeout: 10_000 });
    await expect(page.getByTestId('flow-save')).toBeEnabled();

    // Save: a new version, and the page reloads from the server.
    await page.getByTestId('flow-save').click();
    await expect(page.getByTestId('designer-message')).toContainText('Saved as version 2');
    await expect(page.getByTestId('version-list').locator('li')).toHaveCount(2);

    // Simulate: the caller presses 1 in the menu, which is not connected, so the path ends at the menu's "0" hang up.
    await page.getByRole('button', { name: 'Simulate a call' }).click();
    await expect(page.getByTestId('sim-path')).toContainText('Call arrives');
    await expect(page.getByTestId('sim-path')).toContainText('Hang up');
    await expect(page.getByTestId('simulator')).toContainText('The call ends with a hang up.');

    // Roll back to version 1: a new version 3 with the starter shape.
    await page.getByRole('button', { name: 'Restore' }).click();
    await expect(page.getByTestId('designer-message')).toContainText('Restored version 1 as a new version');
    await expect(page.getByTestId('version-list').locator('li')).toHaveCount(3);
    await expect(step(page, 'IVR_MENU')).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});
