// @ts-check
// A seller with a full inventory: the picking bar leaves a phone room to pick,
// says where each price comes from, and My Stall changes or removes several
// listings at once.
const { test, expect } = require('@playwright/test');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const skin = (i) => 'Skin ' + String(i).padStart(3, '0');

async function signedIn(page) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 0 })));
}
const inventory = (page, n, more) => page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ count: n, assetCount: n, lastSyncedAt: Date.now(),
  items: Array.from({ length: n }, (_, k) => { const id = String(1001 + k); return { assetId: id, assetIds: [id], quantity: 1, name: skin(k + 1), type: 'Hat',
    iconUrl: null, tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', catalogueId: 1001 + k, suggestedPrice: 5, steamPrice: null,
    listedCount: 0, listableQuantity: 1, listableAssetIds: [id], unlistableReason: null, ...more(k + 1) }; }) })));
const tick = (page, i) => page.locator('.inventory-item').nth(i - 1).locator('.sell-bulk-check').click();

test('each price says where it comes from, and one with no price says so', async ({ page }) => {
  await signedIn(page);
  await inventory(page, 8, (i) => (i === 2 ? { suggestedPrice: 0, steamPrice: 3 } : i === 3 ? { suggestedPrice: 0 } : {}));
  await page.goto('/sell');
  for (const i of [1, 2, 3]) await tick(page, i);
  const rows = page.getByRole('group', { name: 'Price of each item' }).locator('label');
  await expect(rows.nth(0)).toContainText('lowest price here');
  await expect(rows.nth(1)).toContainText('Steam price');
  await expect(rows.nth(2)).toContainText('no price yet');
  await page.getByLabel('Price for Skin 001 in USD').fill('9');
  await expect(rows.nth(0)).not.toContainText('lowest price here');
});

test('on a phone the picking bar stays small until the prices are asked for', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  await inventory(page, 60, () => ({}));
  await page.goto('/sell');
  await page.getByTestId('bulk-select-more').click();
  const bar = page.locator('.sell-bulk-bar');
  await expect(bar).toContainText('You receive $98.00 if all sell');
  await expect(bar.getByRole('button', { name: 'List 20 items' })).toBeVisible();
  expect(await bar.evaluate((e) => e.offsetHeight)).toBeLessThan(200);
  await bar.getByRole('button', { name: 'Edit prices' }).click();
  await expect(page.getByLabel('Price for Skin 001 in USD')).toHaveValue('5.00');
});

const row = (id, more = {}) => ({ id, price: 10, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 1, listedAt: Date.now(),
  item: { id: 1000 + id, name: skin(id), category: 'Hats', lowestPrice: 10 }, ...more });
async function stall(page) {
  await signedIn(page);
  let rows = [row(1), row(2), row(3), row(4), row(5, { listingType: 'AUCTION', bidCount: 2, currentBid: 12, expiresAt: Date.now() + 9e6 })];
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json(rows)));
  await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([])));
  return (ids) => { rows = rows.filter((l) => !ids.includes(l.id)); };
}

test('several listings come down with one question, and one that stays is named', async ({ page }) => {
  const drop = await stall(page);
  const sent = [];
  await page.route('**/api/listings/my-stall/cancel', (r) => {
    sent.push(r.request().postDataJSON());
    drop([1, 2]);
    return r.fulfill(json({ cancelled: [1, 2], failed: [{ listingId: 3, code: 'LISTING_NOT_AVAILABLE', message: 'This listing is no longer available.' }] }));
  });
  await page.goto('/me/stall');
  await expect(page.getByRole('checkbox', { name: 'Select Skin 005' })).toHaveCount(0);
  for (const i of [1, 2, 3]) await page.locator(`.stall-row[data-listing-id="${i}"] .sell-bulk-check`).click();
  const bar = page.getByTestId('stall-bulk-bar');
  await expect(bar).toContainText('3 selected');
  await expect(bar).toContainText('You receive $29.40 if all sell, after the 2% fee.');
  await bar.getByRole('button', { name: 'Take down 3' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('Skin 001, Skin 002, Skin 003.');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Take down 3' }).click();
  await expect(page.getByText('Took down 2 listings. 1 stayed up. Skin 003: This listing is no longer available.')).toBeVisible();
  expect(sent).toEqual([{ listingIds: [1, 2, 3] }]);
  await expect(page.locator('.stall-row')).toHaveCount(3);
  await expect(bar).toContainText('1 selected');
});

test('the price change goes to the picked listings only', async ({ page }) => {
  await stall(page);
  const sent = [];
  await page.route('**/api/listings/my-stall/bulk-adjust', (r) => { sent.push(r.request().postDataJSON()); return r.fulfill(json({ touched: 2, skipped: 0 })); });
  await page.goto('/me/stall');
  await page.getByTestId('stall-select-all').click();
  await expect(page.getByTestId('stall-bulk-bar')).toContainText('4 selected');
  for (const i of [3, 4]) await page.locator(`.stall-row[data-listing-id="${i}"] .sell-bulk-check`).click();
  await page.getByRole('button', { name: 'Change prices' }).click();
  await expect(page.getByRole('dialog', { name: 'Change 2 prices' })).toBeVisible();
  await page.getByRole('button', { name: '-5%', exact: true }).click();
  await page.getByRole('button', { name: '-5% to 2' }).click();
  await expect(page.getByText('Discounted 5% across 2 listings.')).toBeVisible();
  expect(sent).toEqual([{ percent: -5, listingIds: [1, 2] }]);
  await expect(page.getByTestId('stall-bulk-bar')).toHaveCount(0);
});
