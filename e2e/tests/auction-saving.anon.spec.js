// @ts-check
const { test, expect } = require('@playwright/test');

// "Save 45%" and "-45%" worked out from an auction's starting bid: nobody can
// buy at that price. Only a price to buy at is compared with Steam. Made-up
// listings; every answer about them is given here.
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const item = (id, name, over = {}) => ({ id, name, rarity: 'Standard', category: 'Hats', isListed: true, supply: 8, lowestPrice: 5.5,
  steamPrice: 10, steamReference: 10, steamStatus: 'PRICED', steamStale: false, steamUpdatedAt: Date.now() - 60_000, ...over });
const row = (id, it, over = {}) => ({ id, status: 'ACTIVE', listingType: 'BUY_NOW', price: 5.5, currentBid: null, bidCount: 0, sellerUserId: 9,
  sellerName: 'sam', listedAt: Date.now() - 60_000, expiresAt: null, item: it, ...over });
const auction = { listingType: 'AUCTION', expiresAt: Date.now() + 7200_000 };
const quiet = async (page) => {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ signedIn: false })));
};

test('market cards and rows claim a saving on a fixed price only', async ({ page }) => {
  await quiet(page);
  await page.route((u) => u.pathname === '/api/listings', (r) => r.fulfill(json([
    row(1, item(1, 'Fixed Hat')), row(2, item(2, 'Fresh Auction'), auction),
    row(3, item(3, 'Bid Auction'), { ...auction, currentBid: 6, bidCount: 2 })])));
  await page.goto('/market');
  const card = (name) => page.locator('.grid-card', { hasText: name });
  await expect(card('Fixed Hat').locator('.grid-discount')).toHaveText('−45%');
  for (const name of ['Fresh Auction', 'Bid Auction']) {
    await expect(card(name).locator('.grid-price')).toContainText(name === 'Fresh Auction' ? 'Starting bid $5.50' : 'Bid $6.00');
    await expect(card(name).locator('.grid-discount')).toHaveCount(0);
    // Where Steam stands is still said, or the bids are.
    await expect(card(name)).toContainText(name === 'Fresh Auction' ? 'Steam $10.00' : '2 bids');
  }
  await page.getByRole('button', { name: 'Table view' }).click();
  const tr = (name) => page.locator('.listing-table tbody tr', { hasText: name });
  await expect(tr('Fixed Hat').locator('.grid-discount')).toHaveText('−45%');
  await expect(tr('Fresh Auction')).toBeVisible();
  await expect(tr('Fresh Auction').locator('.grid-discount')).toHaveCount(0);
  await expect(tr('Bid Auction').locator('.grid-discount')).toHaveCount(0);
});

test('an item page claims a saving only when a copy can be bought', async ({ page }) => {
  await quiet(page);
  const it = item(5, 'End Hat');
  let rows = [row(71, it, auction)];
  await page.route('**/api/items/5', (r) => r.fulfill(json(it)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json(rows)));
  await page.route(/\/api\/listings\/\d+(\?|$)/, (r) => r.fulfill(json(rows[0])));
  await page.goto('/item/5');
  const box = page.locator('.item-steam');
  await expect(box).toContainText('Steam $10.00');
  await expect(page.locator('.listing-cost')).toContainText('opening bid');
  await expect(box.locator('.grid-discount')).toHaveCount(0);
  await expect(page.locator('.listing-cost')).not.toContainText('vs Steam');

  rows = [row(71, it, auction), row(80, it, { price: 8 })];
  await page.reload();
  await expect(box.locator('.grid-discount')).toHaveText('Save 20%');
  await expect(page.locator('.listing-cost', { hasText: 'opening bid' })).not.toContainText('vs Steam');
  await expect(page.locator('.listing-cost', { hasText: '$8.00' })).toContainText('−20% vs Steam');
});
