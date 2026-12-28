// @ts-check
// Selling a few hundred skins: buyers' offers show on every row, one press
// fills the 20 a bulk list takes, a listing can be found, and the price box
// holds the price the form suggests.
const { test, expect } = require('@playwright/test');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const skin = (i) => 'Skin ' + String(i).padStart(3, '0');

async function signedIn(page) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 0 })));
  // Like the server: the first 200 ids are answered, the rest are dropped.
  await page.route('**/api/buy-orders/count/bulk*', (r) => {
    const ids = (new URL(r.request().url()).searchParams.get('ids') || '').split(',').slice(0, 200);
    return r.fulfill(json(Object.fromEntries(['1010', '1290'].filter((id) => ids.includes(id)).map((id) => [id, { count: 1, bestBid: 4 }]))));
  });
}
const inventory = (page, n, more = () => ({})) => page.route('**/api/steam/inventory*', (r) => {
  const items = Array.from({ length: n }, (_, k) => { const i = k + 1, id = String(1000 + i); return { assetId: id, assetIds: [id], quantity: 1,
    name: skin(i), type: 'Hat', iconUrl: null, tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', catalogueId: 1000 + i,
    suggestedPrice: 5, steamPrice: null, listedCount: 0, listableQuantity: 1, listableAssetIds: [id], unlistableReason: null, ...more(i) }; });
  return r.fulfill(json({ items, count: n, assetCount: n, lastSyncedAt: Date.now() }));
});

test('Sell shows a buyer waiting for the 290th skin too', async ({ page }) => {
  await signedIn(page);
  await inventory(page, 300);
  await page.goto('/sell');
  await expect(page.getByRole('button', { name: /^Quick Sell/ })).toHaveCount(2);
});

test('one press selects 20 to list, the ones with a price first', async ({ page }) => {
  await signedIn(page);
  await inventory(page, 30, (i) => (i <= 5 ? { suggestedPrice: 0 } : i === 6 ? { tradable: false, unlistableReason: 'NOT_TRADABLE' } : {}));
  await page.goto('/sell');
  await page.getByTestId('bulk-select-more').click();
  await expect(page.locator('.sell-bulk-bar')).toContainText('20 selected for bulk list');
  await expect(page.getByRole('button', { name: 'List 20 items' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Select Skin 001 for bulk listing' })).not.toBeChecked();
  await page.getByTestId('bulk-select-more').click();
  await expect(page.locator('.sell-bulk-bar')).toContainText('20 selected for bulk list');
});

test('Select takes only what the search shows', async ({ page }) => {
  await signedIn(page);
  await inventory(page, 30);
  await page.goto('/sell');
  await page.getByLabel('Search your inventory').fill('Skin 01');
  await page.getByRole('button', { name: 'Select 10 to list', exact: true }).click();
  await expect(page.locator('.sell-bulk-bar')).toContainText('10 selected for bulk list');
});

test('My Stall finds one listing among many and shows its buyer', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json(Array.from({ length: 300 }, (_, k) => ({ id: k + 1, price: 10, status: 'ACTIVE',
    listingType: 'BUY_NOW', sellerUserId: 1, listedAt: Date.now(), item: { id: 1001 + k, name: skin(k + 1), category: 'Hats', lowestPrice: 10 } })))));
  await page.goto('/me/stall');
  await expect(page.locator('.stall-row')).toHaveCount(300);
  await expect(page.getByRole('button', { name: 'Match $4.00' })).toHaveCount(2);
  await page.getByLabel('Search your listings').fill('skin 290');
  await expect(page.locator('.stall-row')).toHaveCount(1);
  await expect(page.locator('.stall-row')).toContainText('Skin 290');
  await page.getByLabel('Search your listings').fill('nothing');
  await expect(page.getByText('No listings match your search.')).toBeVisible();
});

for (const steamPrice of [null, 20]) {
  test(`the price box holds the suggested price (Steam: ${steamPrice})`, async ({ page }) => {
    await signedIn(page);
    await inventory(page, 1, () => ({ suggestedPrice: 0, steamPrice }));
    await page.route('**/api/listings/item/1001', (r) => r.fulfill(json([])));
    await page.route('**/api/items/1001/recent-sales', (r) => r.fulfill(json([{ price: 8 }, { price: 8 }, { price: 9 }])));
    await page.goto('/sell');
    await page.getByRole('button', { name: /^List Skin 001 for sale/ }).click();
    await expect(page.locator('.sell-pick-anchor')).toHaveText('$8.00');
    await expect(page.getByLabel('Asking price')).toHaveValue('8.00');
  });
}

test('recent sales that arrive late leave a typed price alone', async ({ page }) => {
  await signedIn(page);
  await inventory(page, 1, () => ({ suggestedPrice: 0 }));
  let release = () => {};
  const held = new Promise((r) => { release = () => r(undefined); });
  await page.route('**/api/listings/item/1001', (r) => r.fulfill(json([])));
  await page.route('**/api/items/1001/recent-sales', async (r) => { await held; return r.fulfill(json([{ price: 8 }])); });
  await page.goto('/sell');
  await page.getByRole('button', { name: /^List Skin 001 for sale/ }).click();
  await page.getByLabel('Asking price').fill('12');
  release();
  await expect(page.locator('.sell-pick-anchor')).toHaveText('$8.00');
  await expect(page.getByLabel('Asking price')).toHaveValue('12');
});

test('the Sell banner opens the trade URL box, in view', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ ...ME, tradeUrl: null })));
  await page.route('**/api/profile/me', (r) => r.fulfill(json({ user: { ...ME, tradeUrl: null } })));
  await page.route('**/api/custody', (r) => r.fulfill(json({ custodial: true })));
  await inventory(page, 1);
  await page.goto('/sell');
  await page.getByTestId('sell-trade-url-needed').getByRole('link', { name: 'Open Profile' }).click();
  await expect(page.getByRole('textbox', { name: 'Steam trade URL' })).toBeFocused();
  await expect(page.getByRole('textbox', { name: 'Steam trade URL' })).toBeInViewport();
  await expect(page).toHaveURL(/\/profile\/personal$/);
});
