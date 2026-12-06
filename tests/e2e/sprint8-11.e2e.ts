// Sprints 8 to 11 Playwright E2E: the Admin pages of the web app, driven in the browser as an Admin of devtest.
//   S8-1   /campaigns: create a campaign (caller ID and ring group come from the tenant's own seed), then delete it.
//   S9-1   /billing: the balances page renders for an Admin (read-only: nothing is charged or paid here).
//   S9-2   /numbers: the search form renders. A search runs only when the number provider is the in-memory double.
//          Nothing is previewed or purchased, because a purchase bills the tenant.
//   S10-1  /inbox: the empty state renders. Precondition: devtest has no open conversation (a fresh seed).
//   S11-1  /automations: the rule form refuses an incomplete rule with a reason per field, then saves a valid one.
import { expect, test } from '@playwright/test';
import { AUTH_API_URL, openApp } from './support/app.js';
import { envValue, expectNoLeftovers, flushRateLimits, flushTestRevocations } from './support/stack.js';

test.beforeEach(async () => {
  await flushRateLimits();
  await flushTestRevocations();
});

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) return;
  await expectNoLeftovers(30_000);
});

/**
 * True when the API wires the in-memory number provider. Mirrors createNumberProvider(): `NUMBER_PROVIDER` unset or
 * `memory`, and never in production. Anything else is a carrier, and a search would reach it.
 */
function numberProviderIsMemoryDouble(): boolean {
  const provider = (envValue('NUMBER_PROVIDER') ?? '').trim().toLowerCase();
  const production = envValue('NODE_ENV') === 'production';
  return (provider === '' || provider === 'memory') && !production;
}

test('S8-1. an Admin creates a campaign on /campaigns and deletes the draft again', async ({ browser }) => {
  const ctx = await browser.newContext();
  try {
    const { page } = await openApp(ctx, 'devtest', 'admin', '/campaigns');
    await expect(page.getByRole('heading', { name: 'Outbound campaigns' })).toBeVisible();

    // The seed gives devtest an enabled number and a ring group, so the form has a usable default for both.
    await expect(page.getByTestId('campaign-caller')).not.toHaveValue('');
    await expect(page.getByTestId('campaign-group')).not.toHaveValue('');

    const name = `E2E campaign ${Date.now()}`;
    await page.getByTestId('campaign-name').fill(name);
    await page.getByTestId('campaign-create-submit').click();

    const list = page.getByTestId('campaigns-list');
    const row = list.locator('li', { hasText: name });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row.getByTestId('campaign-status')).toHaveText('DRAFT');

    // A draft can be deleted, so the run leaves nothing behind.
    await row.getByRole('button', { name: 'Delete' }).click();
    await expect(row).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await ctx.close();
  }
});

test('S9-1. /billing renders the balances page for an Admin', async ({ browser }) => {
  const ctx = await browser.newContext();
  try {
    const { page } = await openApp(ctx, 'devtest', 'admin', '/billing');
    await expect(page.getByRole('heading', { name: 'Billing', exact: true })).toBeVisible();

    const cards = page.getByTestId('billing-cards');
    for (const id of ['card-owed', 'card-paid', 'card-cap', 'card-outbound']) {
      await expect(cards.getByTestId(id)).toBeVisible();
    }
    // Each card: label, then the value. The value is the second paragraph.
    await expect(cards.getByTestId('card-outbound').locator('p').nth(1)).toHaveText(/^(Allowed|Refused)$/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Invoices' })).toBeVisible();
  } finally {
    await ctx.close();
  }
});

test('S9-2. /numbers shows the search form, and searches only against the in-memory double', async ({ browser }) => {
  const ctx = await browser.newContext();
  try {
    const { page } = await openApp(ctx, 'devtest', 'admin', '/numbers');
    await expect(page.getByRole('heading', { name: 'Number Shop' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Search the carrier inventory' })).toBeVisible();
    await expect(page.getByLabel('Country code')).toHaveValue('US');
    await expect(page.getByLabel('Area code')).toBeVisible();
    await expect(page.getByTestId('numbers-search')).toBeEnabled();

    if (!numberProviderIsMemoryDouble()) {
      // A carrier answers the search, and the search could reach it. Stop at the form.
      test.info().annotations.push({ type: 'search-skipped', description: 'NUMBER_PROVIDER is not the in-memory double' });
      return;
    }

    await page.getByLabel('Area code').fill('305');
    await page.getByTestId('numbers-search').click();
    // Either the double has numbers for that area code, or the page says there are none. Never an error.
    await expect(page.getByTestId('search-results').or(page.getByText('No numbers match this search.'))).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('numbers-error')).toHaveCount(0);
    // Preview and purchase are deliberately not clicked.
  } finally {
    await ctx.close();
  }
});

test('S10-1. /inbox shows the empty state when there is no open conversation', async ({ browser }) => {
  const ctx = await browser.newContext();
  try {
    const s = await openApp(ctx, 'devtest', 'admin', '/inbox');
    await expect(s.page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();

    // The precondition is checked against the API, so a failure here means the tenant is not empty, not a UI fault.
    const res = await s.page.request.get(`${AUTH_API_URL}/inbox/conversations?status=OPEN`, {
      headers: { authorization: `Bearer ${s.accessToken}` },
    });
    expect(res.status()).toBe(200);
    expect(await res.json(), 'devtest must have no open conversation for this check').toEqual([]);

    await expect(s.page.getByTestId('conversation-list').getByText('No conversations here yet.')).toBeVisible({ timeout: 15_000 });
    await expect(s.page.getByText('Select a conversation to read it.')).toBeVisible();
  } finally {
    await ctx.close();
  }
});

test('S11-1. /automations refuses an incomplete rule, names each field, and saves a valid rule', async ({ browser }) => {
  const ctx = await browser.newContext();
  try {
    const { page } = await openApp(ctx, 'devtest', 'admin', '/automations');
    await expect(page.getByRole('heading', { name: 'Automations', exact: true })).toBeVisible();
    const form = page.getByTestId('rule-form');
    const addRule = form.getByRole('button', { name: 'Add rule' });

    // Submitting an empty rule sends nothing and says what is missing, in the field.
    await addRule.click();
    await expect(page.getByText('Enter a name for the rule.')).toBeVisible();
    await expect(page.getByLabel('Name', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Enter whole seconds from 0 to 86400.')).toBeVisible();
    await expect(page.getByText('Enter a title for the task.')).toBeVisible();
    await expect(page.getByTestId('automations-message')).toHaveCount(0);
    // Focus goes to the first field that needs a value.
    await expect(page.getByLabel('Name', { exact: true })).toBeFocused();

    // An out-of-range duration is refused by the same rule.
    await page.getByLabel('Seconds', { exact: true }).fill('90000');
    await addRule.click();
    await expect(page.getByText('Enter whole seconds from 0 to 86400.')).toBeVisible();

    // A valid rule is saved, shows in the list, and is removed again.
    const name = `E2E rule ${Date.now()}`;
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByLabel('Seconds', { exact: true }).fill('60');
    await page.getByLabel('Task title', { exact: true }).fill('Call back the caller');
    await expect(page.getByText('Enter a name for the rule.')).toHaveCount(0);
    await addRule.click();

    await expect(page.getByTestId('automations-message')).toHaveText('Rule saved.', { timeout: 15_000 });
    const row = page.getByTestId('rule-list').locator('li', { hasText: name });
    await expect(row).toBeVisible();
    await expect(row).toContainText('Longer than 60 seconds');

    await row.getByRole('button', { name: 'Delete' }).click();
    await expect(row).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await ctx.close();
  }
});
