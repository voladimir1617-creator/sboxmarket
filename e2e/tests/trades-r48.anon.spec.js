// @ts-check
const { test, expect } = require('@playwright/test');

// Trades on a computer: short rows with the next step in them, the rest under
// Details. Every page waits, fails and writes a day the same way.
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0 };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const HOUR = 3600_000;
const now = Date.now();
const trade = (id, state, over = {}) => ({ id, state, itemName: `Hat ${id}`, itemId: 11, price: 5, feeAmount: 0.1, buyerUserId: 3, sellerUserId: 9, counterpartyName: 'dave',
  createdAt: now - id * HOUR, updatedAt: now - id * HOUR, expiresAt: now + 48 * HOUR, ...over });

async function account(page, routes = {}) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  for (const [url, body] of Object.entries({ 'auth/steam/me': ME, 'profile/me': { user: ME, accountStanding: { level: 'GOOD' } }, trades: [], ...routes })) {
    await page.route('**/api/' + url, (r) => (body === 'hang' ? undefined : r.fulfill(body === 500 ? json({ error: 'x' }, 500) : json(body))));
  }
}

test('a trade row is short: main button and Dispute, the rest under Details', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await account(page, { trades: [trade(1, 'PENDING_SELLER_ACCEPT', { buyerUserId: 9, sellerUserId: 3 }), trade(2, 'PENDING_SELLER_ACCEPT'), trade(3, 'VERIFIED'), trade(4, 'CANCELLED')] });
  await page.goto('/profile/trades');
  const row = page.locator('#trade-1');
  await expect(row.getByRole('button', { name: /^Accept/ })).toBeVisible({ timeout: 20_000 });
  await expect(row.getByRole('button', { name: 'Dispute' })).toBeVisible();
  await expect(page.locator('#trade-2').getByRole('button', { name: 'Dispute' })).toBeVisible();
  for (const h of await page.locator('.trade-row').evaluateAll((r) => r.map((x) => x.getBoundingClientRect().height))) expect(h).toBeLessThan(160);
  const rest = [row.getByRole('button', { name: 'Cancel' }), row.getByRole('button', { name: /^Report/ }), row.getByRole('button', { name: /^Chat/ }), row.locator('.trade-progress-stepper')];
  for (const x of rest) await expect(x).toBeHidden();
  const more = row.getByRole('button', { name: /^Details of Hat 1/ });
  await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  for (const x of rest) await expect(x).toBeVisible();
  // The short line gives way to the full one.
  await expect(row.locator('.trade-next')).toHaveCount(0);
  await expect(row.getByText(/You get \$4\.90/)).toBeVisible();
});

test('the steps of an open trade and the dates are under More, and show when in use', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await account(page, { trades: [trade(1, 'PENDING_SELLER_SEND'), trade(2, 'PENDING_SELLER_ACCEPT'), trade(3, 'VERIFIED')] });
  await page.goto('/profile/trades');
  const tabs = page.getByRole('group', { name: 'Trade state' });
  await expect(tabs.getByRole('button')).toHaveText(['All', 'Open', 'Verified', 'Disputed', 'Cancelled'], { timeout: 20_000 });
  const more = page.locator('.trade-filter-bar summary');
  await more.click();
  await page.getByRole('group', { name: 'Step of an open trade' }).getByRole('button', { name: 'Awaiting Steam offer' }).click();
  await expect(page.locator('.trade-row')).toHaveCount(1);
  await expect(tabs.getByRole('button', { name: 'Awaiting Steam offer' })).toHaveAttribute('aria-pressed', 'true');
  await tabs.getByRole('button', { name: 'All' }).click();
  await more.click();
  await page.getByLabel('Date range end').fill('2020-01-01');
  await expect(page.getByText('No trades match this filter.')).toBeVisible();
  await expect(more).toHaveText('More1');
});

test('lists wait as grey rows, the watchlist as grey cards', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sb_watchlist', JSON.stringify([999002, 999003])));
  await account(page, { trades: 'hang', wallet: 'hang', 'listings/my-stall': 'hang', 'items/batch**': 'hang' });
  for (const [path, name] of [['/profile/trades', 'Loading trades'], ['/wallet', 'Loading wallet'], ['/me/stall', 'Loading your stall']]) {
    await page.goto(path);
    await expect(page.getByRole('status', { name }).locator('.offer-row')).toHaveCount(3, { timeout: 20_000 });
  }
  await page.goto('/watchlist');
  await expect(page.getByTestId('watchlist-loading').locator('.skeleton-card')).toHaveCount(2, { timeout: 20_000 });
});

test('market, item and watchlist fail as every page does: an icon, a title, a blue Retry', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sb_watchlist', JSON.stringify([999002])));
  await account(page, { 'listings?*': 500, 'listings/item/**': 500, 'items/**': 500 });
  for (const [path, title] of [['/market', "Couldn't load listings"], ['/item/4', "Couldn't load this item"], ['/watchlist', "Couldn't load your watchlist"]]) {
    await page.goto(path);
    const box = page.getByRole('alert').filter({ has: page.getByRole('heading', { name: title }) });
    await expect(box.locator('.empty-icon svg, .empty-icon .mi').first()).toBeVisible({ timeout: 20_000 });
    await expect(box.getByRole('button', { name: 'Retry' })).toHaveClass(/btn-accent/);
  }
});

test('Item not found has its title where Page not found has it', async ({ page }) => {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const tops = [];
    for (const path of ['/item/99999999', '/nothing-here']) {
      await page.goto(path);
      const title = page.getByRole('heading', { level: 1, name: /not found/ });
      await expect(title).toBeVisible({ timeout: 20_000 });
      tops.push((await title.boundingBox())?.y || 0);
    }
    expect(Math.abs(tops[0] - tops[1])).toBeLessThanOrEqual(1);
  }
});
