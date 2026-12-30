// @ts-check
// One hand across the lists: prices keep their column, CSV is under More,
// dates and search under Filter on a phone, and an empty list is only words
// and its buttons.
const { test, expect } = require('@playwright/test');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', role: 'USER', signedIn: true, sessionEpoch: 0, emailVerified: true };
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const HOUR = 3600_000;
const now = Date.now();

async function account(page, over = {}) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  for (const [url, body] of Object.entries({
    'auth/steam/me': ME, 'profile/me': { user: ME, accountStanding: { level: 'GOOD' } }, wallet: { id: 1, balance: 50, currency: 'USD' },
    trades: [], 'offers/incoming*': [], 'offers/outgoing*': [], 'bids/my-active': [], 'buy-orders*': [], 'wallet/transactions*': [],
    'listings/my-stall': [], 'listings/my-stall/pending-escrow': [], watchlist: [], cart: [], ...over
  })) await page.route('**/api/' + url, (r) => r.fulfill(json(body)));
}
const item = (id, more = {}) => ({ id, name: `Hat ${id}`, category: 'Hats', rarity: 'Standard', lowestPrice: 5, ...more });
const listing = (id, more = {}) => ({ id, price: 5 * id, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 1, listedAt: now - HOUR, item: item(100 + id), ...more });
const edges = (l) => l.evaluateAll((a) => [...new Set(a.map((x) => Math.round(x.getBoundingClientRect().right)))]);
const more = (page) => page.getByRole('main').locator('summary', { hasText: /^More$/ });

test('Cart: a row already on the watchlist says so and keeps the price column', async ({ page }) => {
  await account(page, { cart: [1, 2], watchlist: [101] });
  await page.addInitScript(() => {
    localStorage.setItem('sb_cart', JSON.stringify([1, 2].map((id) => ({ id, itemId: 100 + id, name: `Hat ${id}`, price: 5 * id, thumb: null }))));
    localStorage.setItem('sb_cart_synced:1', '1');
    localStorage.setItem('sb_watchlist', '[101]');
  });
  for (const id of [1, 2]) await page.route(`**/api/listings/${id}`, (r) => r.fulfill(json(listing(id, { sellerUserId: 2, sellerName: 'bob' }))));
  await page.goto('/cart');
  await expect(page.getByRole('main').getByText('On your watchlist')).toHaveCount(1, { timeout: 20_000 });
  await expect(page.getByRole('main').getByRole('button', { name: 'Save for later' })).toHaveCount(1);
  expect(await edges(page.getByRole('main').locator('.cart-price'))).toHaveLength(1);
});

for (const width of [390, 1440]) {
  test(`My Stall: Match does not move the price at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await account(page, { 'listings/my-stall': [listing(1, { item: item(101, { topBuyOrderPrice: 2 }), topBuyOrder: 2, topBuyOrderPrice: 2 }), listing(2)] });
    await page.goto('/me/stall');
    await expect(page.locator('.stall-row')).toHaveCount(2, { timeout: 20_000 });
    const x = await page.locator('.stall-row .price-val').evaluateAll((a, right) => a.map((e) => Math.round(e.getBoundingClientRect()[right ? 'right' : 'left'])), width > 900);
    expect(new Set(x).size).toBe(1);
  });
}

test('CSV is under More, and on a phone search and the dates of bids are under Filter', async ({ page }) => {
  await account(page, {
    trades: [1, 2, 3, 4].map((id) => ({ id, state: 'VERIFIED', itemName: `Hat ${id}`, itemId: 11, price: 5, buyerUserId: 1, sellerUserId: 9, counterpartyName: 'dave', createdAt: now, updatedAt: now })),
    'offers/incoming*': [{ id: 1, listingId: 1, itemId: 11, itemName: 'Cap', amount: 4, askingPrice: 5, status: 'PENDING', author: 'BUYER', buyerUserId: 9, sellerUserId: 1, buyerName: 'dave', createdAt: now, updatedAt: now, expiresAt: now + 48 * HOUR }],
    'bids/my-active': [{ id: 71, itemId: 11, listingId: 71, itemName: 'Coat', amount: 10, maxAmount: 10, listingCurrentBid: 10, status: 'WINNING', kind: 'MANUAL', createdAt: now, listingExpiresAt: now + 5 * HOUR }],
    'wallet/transactions*': [{ id: 1, type: 'DEPOSIT', status: 'COMPLETED', amount: 50, currency: 'USD', description: 'Card deposit', createdAt: now }]
  });
  for (const [path, tool] of [['/profile/trades', 'Search trades'], ['/offers', null], ['/profile/autobids', 'Date range start'], ['/profile/transactions', null]]) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(path);
    const csv = page.getByRole('main').getByRole('link', { name: /CSV/ });
    await expect(more(page)).toBeVisible({ timeout: 20_000 });
    await expect(csv).toBeHidden();
    await more(page).click();
    await expect(csv).toBeVisible();
    await page.keyboard.press('Escape');
    const field = tool ? page.getByLabel(tool) : page.getByRole('main').getByPlaceholder(/^Search/);
    await expect(field).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(field).toBeHidden();
    await page.getByRole('button', { name: /^Filter/ }).click();
    await expect(field).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  }
});

test('An empty list has no filters, no 0, one blue button and no arrows', async ({ page }) => {
  await account(page);
  for (const path of ['/profile/trades', '/offers', '/profile/autobids', '/buy-orders', '/profile/transactions', '/watchlist', '/me/stall', '/cart']) {
    await page.goto(path);
    const main = page.getByRole('main');
    await expect(main.locator('.empty-state-title').first()).toBeVisible({ timeout: 20_000 });
    await expect(more(page)).toHaveCount(0);
    await expect(main.locator('.wallet-tx-filter-chip')).toHaveCount(0);
    await expect(main.locator('.filter-count')).toHaveCount(0);
    await expect(main.locator('.btn-accent')).toHaveCount(1);
    expect(await main.locator('.btn').allInnerTexts().then((t) => t.join(' '))).not.toMatch(/[→←]/);
  }
});

test('Buy Orders says what it is before it asks for a trade URL', async ({ page }) => {
  await account(page);
  await page.goto('/buy-orders');
  const title = await page.getByText('No buy orders yet').boundingBox({ timeout: 20_000 });
  const ask = await page.getByRole('main').getByPlaceholder(/steamcommunity/).boundingBox();
  expect(title?.y).toBeLessThan(ask?.y || 0);
});

test('The chat icon stays in the header at 360, with nothing past the edge', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await account(page);
  await page.goto('/me/stall');
  await expect(page.locator('.nav-right').getByRole('link', { name: 'Offers' })).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});
