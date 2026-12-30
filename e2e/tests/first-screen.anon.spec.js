// @ts-check
const { test, expect } = require('@playwright/test');

// The first screen of an item page: what it costs, the button, and that the
// payment is held. The picture used to push the last two below the fold.
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const DAY = 86400_000;
const SIZES = [[320, 640], [360, 740], [390, 844], [390, 664], [768, 1024]];
const it = { id: 5, name: 'Copy Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 24.5, isListed: true, supply: 1, totalSold: 3 };

async function item(page, rows, sold = null) {
  await page.route('**/api/items/5', (r) => r.fulfill(json(it)));
  await page.route('**/api/items/5/velocity', (r) => r.fulfill(json({ soldLast24h: 0, soldLast7d: 0, soldLast30d: 0, volumeLast30d: 0, lastSoldPrice: sold, lastSoldAt: sold ? Date.now() - 3600_000 : null })));
  const all = rows.map((x) => ({ id: 70, item: it, price: 24.5, status: 'ACTIVE', listingType: 'BUY_NOW',
    sellerUserId: 2, sellerName: 'AtlasTrades', listedAt: Date.now() - DAY, bidCount: 0, currentBid: null, ...x }));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json(all)));
  // The bid panel reads its own copy again.
  await page.route(/\/api\/listings\/70(\?|$)/, (r) => r.fulfill(json(all[0])));
  await page.route('**/api/bids/listing/70', (r) => r.fulfill(json([])));
}
const banner = (page) => page.route('**/api/announcement', (r) => r.fulfill(json({ announcement: { id: -1, severity: 'INFO', createdAt: 0, expiresAt: null,
  message: 'This is a demo of SkinBox. Listings and sales are samples, and no real money moves.' } })));

/** The texts wanted, each wholly on screen and not under a bar or another layer. */
async function onScreen(page, wanted) {
  await expect.poll(() => page.evaluate((want) => {
    const seen = (e) => {
      const r = e.getBoundingClientRect();
      if (!r.width || r.top < 0 || r.bottom > innerHeight || getComputedStyle(e).visibility === 'hidden') return false;
      return [r.top + 2, r.bottom - 2].every((y) => { const top = document.elementFromPoint(r.left + r.width / 2, y); return !!top && (e.contains(top) || top.contains(e)); });
    };
    return want.filter(([sel, text]) => ![...document.querySelectorAll(sel)].some((e) => (e.textContent || '').includes(text) && seen(e)));
  }, wanted), { timeout: 15_000 }).toEqual([]);
}
const ESCROW = '[data-testid="escrow-line"]';

for (const [width, height] of SIZES) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, isMobile: true, hasTouch: true });

    test('in stock: price, Buy and the escrow line, with the demo notice up', async ({ page }) => {
      await banner(page);
      await item(page, [{}]);
      await page.goto('/item/5');
      await expect(page.locator('.announce-banner')).toBeVisible({ timeout: 15_000 });
      await onScreen(page, [['.item-price .accent, .item-buy-bar-price', '$24.50'], ['.item-rail-actions-buy, .item-buy-bar-buy', 'Sign in to buy'], [ESCROW, 'Payment held in escrow']]);
      // Said once, not in the bar and above it.
      expect(await page.locator(ESCROW).evaluateAll((l) => l.filter((e) => getComputedStyle(e).visibility === 'visible' && e.getBoundingClientRect().width).length)).toBe(1);
    });

    test('auction: bid, the way to bid and the escrow line', async ({ page }) => {
      await banner(page);
      await item(page, [{ listingType: 'AUCTION', price: 1, expiresAt: Date.now() + DAY }]);
      await page.goto('/item/5');
      await expect(page.locator('.announce-banner')).toBeVisible({ timeout: 15_000 });
      await onScreen(page, [['.auction-bid, .item-buy-bar-price', '$1.00'], ['.auction-bid-form .btn-accent, .item-buy-bar-buy', 'bid'], [ESCROW, 'Payment held in escrow']]);
    });

    test('sold out: says so, with the last sale beside it', async ({ page }) => {
      await banner(page);
      await item(page, [], 24.97);
      await page.goto('/item/5');
      await expect(page.locator('.announce-banner')).toBeVisible({ timeout: 15_000 });
      await onScreen(page, [['.item-sold .modal-stat-val', 'Sold out'], ['.item-sold .modal-stat-label', 'Last sold $24.97']]);
      // Nothing to pay for, so no word on where a payment waits.
      await expect(page.locator(ESCROW)).toHaveCount(0);
      await expect(page.locator('.modal-stats')).not.toContainText('Listing price');
    });
  });
}

test('a copy SkinBox holds is not said to be in escrow', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await item(page, [{ sellerUserId: null, sellerName: null }]);
  await page.goto('/item/5');
  await expect(page.locator(ESCROW).first()).toContainText("Stays on SkinBox · Can't be moved to Steam", { timeout: 15_000 });
});

test('a seller page has the escrow line under the name, and no empty Delivery time', async ({ page }) => {
  let medianDeliveryMs = null;
  await page.route('**/api/listings/stall/9', (r) => r.fulfill(json({ seller: { id: 9, displayName: 'dave', completedTrades: 0, medianDeliveryMs, joinedAt: Date.now() - 70 * DAY }, listings: [], count: 0 })));
  await page.goto('/stall/9');
  await expect(page.locator('.stall-hero').getByText('Payment held in escrow')).toBeInViewport({ timeout: 15_000 });
  await expect(page.locator('[data-stat="completed"]')).toContainText('0');
  await expect(page.locator('[data-stat="delivery"]')).toHaveCount(0);
  medianDeliveryMs = 5 * 3600_000;
  await page.reload();
  await expect(page.locator('[data-stat="delivery"]')).toContainText('~5h', { timeout: 15_000 });
});

test('the phone bar colours the open page, never Sell on another page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const colour = (name) => page.locator('.csfloat-mobile-nav').getByRole('link', { name, exact: true }).evaluate((e) => getComputedStyle(e).color);
  await page.goto('/market');
  await expect(page.locator('.csfloat-mobile-nav')).toBeVisible({ timeout: 15_000 });
  expect(await colour('Sell')).toBe(await colour('Database'));
  expect(await colour('Market')).not.toBe(await colour('Sell'));
});
