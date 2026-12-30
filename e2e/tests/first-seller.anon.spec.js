// @ts-check
// A first-time seller always knows what he gets, when, and what to do next:
// before signing in, right after listing, on his stall, and once he is paid.
const { test, expect } = require('@playwright/test');
const { answer } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const POLICY = { sellerResponseDays: 3, buyerConfirmDays: 8, saleHoldDays: 8 };
const policy = (page, p = POLICY) => page.route('**/api/listings/delivery-policy', (r) => r.fulfill(json(p)));

async function signedIn(page) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 0 })));
  await policy(page);
}
const row = (id, name, suggestedPrice, more = {}) => ({ assetId: id, assetIds: [id], quantity: 1, name, type: 'Hat', iconUrl: null,
  tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', catalogueId: Number(id),
  suggestedPrice, steamPrice: null, listedCount: 0, listableQuantity: 1, listableAssetIds: [id], unlistableReason: null, ...more });
const inventory = (page, items) => page.route('**/api/steam/inventory*', (r) =>
  r.fulfill(json({ items, count: items.length, assetCount: items.length, lastSyncedAt: Date.now() })));

test('signed out, Sell says what a sale pays and when it can be cashed out', async ({ page }) => {
  await policy(page);
  await page.goto('/sell');
  const steps = page.getByTestId('sell-signed-out-steps');
  await expect(steps).toContainText('$9.80 for a $10.00 sale');
  await expect(steps).toContainText('withdraw it through Stripe from 8 days after the sale completes');
});

test('signed out, a wait the server did not name is left out, not guessed', async ({ page }) => {
  await policy(page, { sellerResponseDays: 3 });
  await page.goto('/sell');
  const steps = page.getByTestId('sell-signed-out-steps');
  await expect(steps).toContainText('$9.80 for a $10.00 sale');
  await expect(steps).not.toContainText('Stripe');
});

test('the inventory estimate also says what is left after the fee, each copy counted', async ({ page }) => {
  await signedIn(page);
  await inventory(page, [row('1', 'Hat A', 10, { quantity: 2, listableQuantity: 2, assetIds: ['1', '3'], listableAssetIds: ['1', '3'] }), row('2', 'Hat B', 5)]);
  await page.goto('/sell');
  await expect(page.locator('.sell-summary')).toContainText('$25.00 est. value, $24.50 after the 2% fee');
});

test('listing several says what they pay and offers the stall link', async ({ page }) => {
  await signedIn(page);
  await inventory(page, [row('1', 'Hat A', 10), row('2', 'Hat B', 5), row('3', 'Hat C', 7)]);
  // One of the three is refused: neither counted nor paid for.
  await page.route('**/api/steam/list-bulk', (r) => r.fulfill(json({
    ok: [{ assetId: '1', id: 11, status: 'ACTIVE' }, { assetId: '2', id: 12, status: 'ACTIVE' }],
    failed: [{ assetId: '3', message: 'Not tradable' }] })));
  await page.goto('/sell');
  for (const n of ['Hat A', 'Hat B', 'Hat C']) await page.getByRole('checkbox', { name: `Select ${n} for bulk listing` }).check({ force: true });
  await expect(page.getByTestId('sell-just-listed')).toHaveCount(0);
  await page.getByRole('button', { name: 'List 3 items' }).click();
  await answer(page, 'List 3 items');
  const note = page.getByTestId('sell-just-listed');
  await expect(note).toContainText('Your 2 items are on sale. You receive $14.70 if all sell, after the 2% fee.');
  await expect(note.getByRole('link', { name: 'My Stall' })).toHaveAttribute('href', '/me/stall');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'share', { configurable: true, value: (d) => { window['shared'] = d.url; return Promise.resolve(); } });
  });
  await note.getByRole('button', { name: 'Share stall' }).click();
  await expect.poll(() => page.evaluate(() => window['shared'])).toMatch(/\/stall\/1$/);
});

test('in Away Mode nothing is said to be on sale', async ({ page }) => {
  await signedIn(page);
  await inventory(page, [row('1', 'Hat A', 10), row('2', 'Hat B', 5)]);
  await page.route('**/api/steam/list-bulk', (r) => r.fulfill(json({
    ok: [{ assetId: '1', id: 11, status: 'ACTIVE', hidden: true }, { assetId: '2', id: 12, status: 'ACTIVE', hidden: true }], failed: [] })));
  await page.goto('/sell');
  for (const n of ['Hat A', 'Hat B']) await page.getByRole('checkbox', { name: `Select ${n} for bulk listing` }).check({ force: true });
  await page.getByRole('button', { name: 'List 2 items' }).click();
  await answer(page, 'List 2 items');
  await expect(page.getByText(/you're in Away Mode/).first()).toBeVisible();
  await expect(page.getByTestId('sell-just-listed')).toHaveCount(0);
});

test('My Stall says what the listings pay, leaving out auctions and hidden ones', async ({ page }) => {
  await signedIn(page);
  const l = (id, price, more = {}) => ({ id, price, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 1, listedAt: Date.now(),
    item: { id: 50 + id, name: 'Hat ' + id, category: 'Hats', rarity: 'Standard' }, ...more });
  await page.route('**/api/listings/my-stall*', (r) => r.fulfill(json([l(1, 10), l(2, 5), l(3, 90, { hidden: true }), l(4, 80, { listingType: 'AUCTION' })])));
  await page.goto('/me/stall');
  await expect(page.getByTestId('stall-net')).toHaveText('Your 2 visible Buy Now listings: you receive $14.70 if all sell, after the 2% fee.');
});

test('a finished sale says what was paid and from when it can be withdrawn', async ({ page }) => {
  await signedIn(page);
  const trade = (id, settledAt) => ({ id, listingId: id, itemId: id, itemName: 'Hat ' + id, buyerUserId: 2, sellerUserId: 1, buyerName: 'Bo',
    price: 10, feeAmount: 0.2, state: 'VERIFIED', createdAt: settledAt, updatedAt: settledAt, settledAt });
  const now = Date.now(), rows = [trade(1, now), trade(2, now - 20 * 86400000)];
  await page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill(json(rows)));
  await page.goto('/profile/trades');
  for (const more of [0, 1]) await page.getByRole('button', { name: /^Details of/ }).nth(more).click({ timeout: 20_000 });
  const free = await page.evaluate((t) => new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }), now + 8 * 86400000);
  await expect(page.getByText(`$9.80 (after the $0.20 fee) was paid into your wallet. You can spend it now and withdraw it from ${free}.`)).toBeVisible();
  // The older sale's wait is over: no date is shown for it.
  await expect(page.getByText('$9.80 (after the $0.20 fee) was paid into your wallet.', { exact: true })).toBeVisible();
});
