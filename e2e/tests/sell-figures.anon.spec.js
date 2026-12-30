// @ts-check
// The figures a seller prices by: never a bid, never the last item's, never a
// skin that is already up, and a sale shows on My Stall while it is open.
const { test, expect } = require('@playwright/test');
const { answer, questionText } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function signedIn(page) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 0 })));
}

const row = (id, name, suggestedPrice, more = {}) => ({ assetId: id, assetIds: [id], quantity: 1, name, type: 'Hat', iconUrl: null,
  tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', catalogueId: Number(id),
  suggestedPrice, steamPrice: null, listedCount: 0, listableQuantity: 1, listableAssetIds: [id], unlistableReason: null, ...more });
const inventory = (page, rows) => page.route('**/api/steam/inventory*', (r) => {
  const items = rows();
  return r.fulfill(json({ items, count: items.length, assetCount: items.length, lastSyncedAt: Date.now() }));
});
const pick = (page, name) => page.getByRole('checkbox', { name: `Select ${name} for bulk listing` }).check({ force: true });

test('an item up only by auction is not priced by its bid', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/listings/inventory', (r) => r.fulfill(json([{ id: 7, price: 60, status: 'SOLD', buyerUserId: 1, sellerUserId: 2,
    item: { id: 71, name: 'Bid Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 0.01, priceIsBid: true, steamPrice: null } }])));
  await page.route('**/api/items/71/recent-sales', (r) => r.fulfill(json([])));
  await page.route('**/api/listings/item/71', (r) => r.fulfill(json([{ id: 8, status: 'ACTIVE', listingType: 'AUCTION', price: 0.01, sellerUserId: 3 }])));
  await page.goto('/sell?source=internal');
  await expect(page.locator('.inventory-floor')).toHaveText('Unpriced');
  await page.getByRole('button', { name: /^Relist Bid Hat/ }).click();
  await expect(page.getByText('It is only up for auction here right now')).toBeVisible();
  await expect(page.getByLabel('Asking price')).toHaveValue('');
  await expect(page.locator('.price-suggest-chip')).toHaveCount(0);
});

test('a skin listed on its own leaves the bulk list, its count and its payout', async ({ page }) => {
  await signedIn(page);
  let up = false;
  await inventory(page, () => [row('901', 'Alpha Hat', 10, up ? { listedCount: 1, listableQuantity: 0, listableAssetIds: [], unlistableReason: 'ALREADY_LISTED' } : {}), row('902', 'Beta Hat', 20)]);
  await page.route('**/api/steam/list', (r) => { up = true; return r.fulfill(json({ id: 1, status: 'ACTIVE' })); });
  await page.goto('/sell');
  await pick(page, 'Alpha Hat');
  await pick(page, 'Beta Hat');
  await expect(page.getByTestId('bulk-payout')).toContainText('$29.40');
  await page.getByRole('button', { name: /^List Alpha Hat for sale/ }).click();
  await page.getByRole('button', { name: 'List for Sale' }).click();
  await expect(page.locator('.sell-bulk-bar')).toContainText('1 selected for bulk list');
  await expect(page.getByTestId('bulk-payout')).toHaveText('You receive $19.60 if all sell, after the 2% fee.');
  await page.getByRole('button', { name: 'List 1 @ $20.00' }).click();
  expect(await questionText(page)).toContain('List 1 item at $20.00 each');
});

test('a skin that failed to list keeps the price typed for it', async ({ page }) => {
  await signedIn(page);
  let up = false;
  await inventory(page, () => (up ? [] : [row('901', 'Alpha Hat', 10)]).concat(row('902', 'Beta Hat', 20)));
  await page.route('**/api/steam/list-bulk', (r) => { up = true; return r.fulfill(json({ ok: [{ assetId: '901', listingId: 1, status: 'ACTIVE' }],
    failed: [{ assetId: '902', code: 'ERROR', message: 'Steam did not answer' }] })); });
  await page.goto('/sell');
  await pick(page, 'Alpha Hat');
  await pick(page, 'Beta Hat');
  await page.getByLabel('Price for Beta Hat in USD').fill('45');
  await page.getByRole('button', { name: 'List 2 items' }).click();
  await answer(page, 'List 2 items');
  await expect(page.locator('.sell-bulk-bar')).toContainText('1 selected for bulk list');
  await expect(page.getByLabel('Bulk list price in USD')).toHaveValue('45');
});

test('a slow answer about the last item does not price this one', async ({ page }) => {
  await signedIn(page);
  await inventory(page, () => [row('901', 'Alpha Hat', 0), row('902', 'Beta Hat', 0)]);
  let release;
  const held = new Promise((r) => { release = r; });
  await page.route('**/api/items/901/recent-sales', async (r) => { await held; return r.fulfill(json([{ price: 99 }])); });
  await page.route('**/api/listings/item/901', async (r) => { await held; return r.fulfill(json([{ id: 5, status: 'ACTIVE', listingType: 'BUY_NOW', price: 98, sellerUserId: 3 }])); });
  await page.route('**/api/items/902/recent-sales', (r) => r.fulfill(json([{ price: 3 }])));
  await page.route('**/api/listings/item/902', (r) => r.fulfill(json([])));
  await page.goto('/sell');
  await page.getByRole('button', { name: /^List Alpha Hat for sale/ }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: /^List Beta Hat for sale/ }).click();
  await expect(page.locator('.sell-pick-anchor')).toHaveText('$3.00');
  const late = page.waitForResponse('**/api/listings/item/901');
  release();
  await late;
  await page.waitForTimeout(300);
  await expect(page.locator('.sell-pick-anchor')).toHaveText('$3.00');
  await expect(page.getByText('cheapest now $98.00')).toHaveCount(0);
});

test('My Stall shows a rating as it is: 2.3 is not 2.29', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/sellers/me/verification-progress', (r) => r.fulfill(json({ verified: false, soldCount: 3, thresholdSales: 10, salesNeeded: 7,
    ratingOk: false, ratingAverage: 2.3, ratingCount: 5, thresholdRating: 4 })));
  await page.goto('/me/stall/analytics');
  await expect(page.getByText('2.3★')).toBeVisible();
});

test('a sale made while My Stall is open takes the listing off and says to send it', async ({ page }) => {
  await signedIn(page);
  let sold = false;
  const live = (id, name) => ({ id, price: 10, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 1, listedAt: Date.now(),
    item: { id: id + 90, name, category: 'Hats', lowestPrice: 10 } });
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json(sold ? [live(2, 'Beta Hat')] : [live(1, 'Alpha Hat'), live(2, 'Beta Hat')])));
  await page.route('**/api/profile/pending-actions', (r) => r.fulfill(json({ sellerTrades: sold ? 1 : 0 })));
  await page.route('**/api/notifications/unread-count', (r) => r.fulfill(json({ unread: sold ? 1 : 0 })));
  await page.route('**/api/notifications?*', (r) => r.fulfill(json({ unread: 1, items: [{ id: 50, kind: 'TRADE_OPENED', title: 'New sale', body: '', read: false, createdAt: Date.now() }] })));
  const first = page.waitForResponse('**/api/notifications/unread-count');
  await page.goto('/me/stall');
  await expect(page.locator('.stall-row')).toHaveCount(2);
  await first;
  sold = true;
  // The bell's own trigger when the visitor comes back to the tab.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('.stall-row')).toHaveCount(1);
  await expect(page.getByTestId('stall-to-send')).toContainText('1 sale waiting for you to send');
});
