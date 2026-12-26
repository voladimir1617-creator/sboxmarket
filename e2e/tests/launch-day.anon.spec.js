// @ts-check
// Launch day: what the first visitors see with nothing, or one skin, on sale.
const { test, expect } = require('@playwright/test');

const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const hat = { id: 901, price: 4.2, listingType: 'BUY_NOW', status: 'ACTIVE', sellerName: 'Ana', sellerUserId: 7, listedAt: Date.now(),
  item: { id: 901, name: 'Plain Cap', category: 'Hats', rarity: 'Standard', lowestPrice: 4.2, supply: 1 } };

async function market(page, rows) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route((u) => u.pathname === '/api/listings', (r) => r.fulfill(
    json(new URL(r.request().url()).searchParams.has('limit') ? { items: rows, total: rows.length, limit: 100, offset: 0 } : rows)));
}

test('front page with nothing on sale: a reason to list, a way to buy, no zero and no blank plates', async ({ page }) => {
  await market(page, []);
  await page.goto('/');
  await expect(page.getByTestId('home-market-empty')).toHaveText('Be the first to sell on SkinBox', { timeout: 20_000 });
  const panel = page.getByRole('region', { name: 'Be the first to sell' });
  await expect(panel).toContainText('Listing is free');
  // A buy order needs an item, and there are none yet; a saved search does not.
  await expect(panel.getByRole('link', { name: 'Set up a saved search' })).toHaveAttribute('href', '/market');
  await expect(page.locator('.csfloat-home-metric').first()).toHaveText('Freeto list a skin');
  await expect(page.locator('.hero-window .plate')).toHaveCount(1); // our mark, not three empty plates
  await expect(page.locator('.csfloat-home-rail-tab')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Start an auction' })).toHaveAttribute('href', '/sell');
});

test('front page with one skin on sale: the window holds that one, and asks for the next', async ({ page }) => {
  await market(page, [hat]);
  await page.goto('/');
  await expect(page.locator('.csfloat-home-hero-feature-name')).toHaveText('Plain Cap', { timeout: 20_000 });
  await expect(page.locator('.hero-window .plate')).toHaveCount(1);
  await expect(page.getByTestId('home-sell-prompt').getByRole('link', { name: 'Sell Items' })).toHaveAttribute('href', '/sell');
  await expect(page.locator('.csfloat-home-metric-num').first()).toHaveText('Free');
});

test('market with nothing on sale: signed out there is still a way in', async ({ page }) => {
  await market(page, []);
  await page.goto('/market');
  const empty = page.locator('.empty-state').filter({ has: page.getByTestId('market-empty') });
  await expect(empty).toContainText('Be the first to sell on SkinBox', { timeout: 20_000 });
  await expect(empty.getByRole('link', { name: 'Sell Items' })).toHaveAttribute('href', '/sell');
  await expect(empty).toContainText('press Save search');
  await expect(page.getByRole('button', { name: 'Save search' })).toBeVisible();
  await expect(page.locator('.results-meta')).toHaveText('No items found');
});

test('database with no items: says how it fills, not that it is loading', async ({ page }) => {
  await page.route((u) => u.pathname === '/api/database', (r) => r.fulfill(json({ items: [], total: 0, indexed: 0 })));
  await page.goto('/db');
  await expect(page.getByRole('heading', { name: 'The database starts with the first listing' })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/still loading/)).toHaveCount(0);
  await expect(page.getByText(/0\s*(indexed|results)/)).toHaveCount(0);
});
