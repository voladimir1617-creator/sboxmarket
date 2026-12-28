// @ts-check
const { test, expect } = require('@playwright/test');

// Past a few hundred listings the page only holds part of the market. All
// answers here are made up in the browser; nothing is read or written.
const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
const row = (id, itemId, price, extra = {}, item = {}) => ({ id, price, listingType: 'BUY_NOW', status: 'ACTIVE', listedAt: 1, sellerName: 's',
  ...extra, item: { id: itemId, name: 'Skin ' + itemId, category: 'Hats', rarity: 'Standard', lowestPrice: price, ...item } });
const json = (r, body) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });

test('past one page, dearest first shows each skin at its cheapest copy', async ({ page }) => {
  const asked = [];
  await page.route(/\/api\/listings\?/, (r) => {
    const q = new URL(r.request().url()).searchParams;
    asked.push(q);
    // The 100 dearest copies hold Skin 1 at $50; its $5 copy is on a later page.
    return json(r, q.get('group') === 'item'
      ? [row(500, 2, 20, { copies: 60 }), row(501, 1, 5, { copies: 61 })]
      : Array.from({ length: 100 }, (_, i) => row(i + 1, 1 + (i % 2), 50)));
  });
  await page.goto(`${JAR}/market`);
  const cards = page.locator('.listing-grid .grid-card-link');
  await expect(cards).toHaveCount(2, { timeout: 20_000 });
  await expect(cards.nth(0)).toHaveAttribute('aria-label', /Skin 2.*20/);
  await expect(cards.nth(1)).toHaveAttribute('aria-label', /Skin 1.*\D5\.00/);
  await expect(page.locator('.results-meta')).toHaveText('2 items found · 121 listings');
});

test('past one page, one much traded skin does not fill the page in any order', async ({ page }) => {
  const asked = [];
  await page.route(/\/api\/listings\?/, (r) => {
    const q = new URL(r.request().url()).searchParams;
    asked.push(q);
    if (q.get('group') !== 'item') return json(r, Array.from({ length: 100 }, (_, i) => row(i + 1, 1, 5)));
    // Between the pages a cheaper copy of Skin 100 took over its row.
    return json(r, Number(q.get('offset') || 0) === 0
      ? { items: Array.from({ length: 100 }, (_, i) => row(1000 + i, 1 + i, 5, { copies: 3 })), total: 101, limit: 100, offset: 0,
          listings: 303, categories: { Hats: 303 }, rarities: { Standard: 303 } }
      : { items: [row(5000, 100, 4, { copies: 4 }), row(5001, 101, 5, { copies: 3 })], total: 101, limit: 100, offset: 75 });
  });
  await page.goto(`${JAR}/market?sort=popularity`);
  const cards = page.locator('.listing-grid .grid-card-link');
  await expect(cards).toHaveCount(100, { timeout: 20_000 });
  // The server's counts cover the pages still to load; the last page brings a new copy.
  const hats = page.locator('.csfloat-subnav-tab', { hasText: 'Hats' }).locator('.filter-count');
  const standard = page.getByRole('radio', { name: /^Standard/ }).locator('.filter-count');
  await expect(page.locator('.results-meta')).toHaveText('101 items found · 303 listings');
  await expect(hats).toHaveText('303');
  await expect(standard).toHaveText('303');
  await page.getByRole('button', { name: /Load more \(300 listings loaded\)/ }).click();
  await expect(cards).toHaveCount(101);
  await expect(page.locator('.results-meta')).toHaveText('101 items found · 304 listings');
  await expect(hats).toHaveText('304');
  await expect(standard).toHaveText('304');
  await expect(cards.nth(99)).toHaveAttribute('aria-label', /Skin 100.*\D4\.00/);
  expect(asked.filter(q => q.get('offset')).every(q => q.get('group') === 'item' && q.get('sort') === 'popularity')).toBe(true);
});

test('a cheaper auction bid does not sink the biggest discount', async ({ page }) => {
  const steam = { steamPrice: 10, steamStale: false };
  await page.route(/\/api\/listings\?/, (r) => json(r, [
    row(1, 1, 4, {}, steam), row(2, 2, 8, {}, steam),
    row(3, 1, 1, { listingType: 'AUCTION', currentBid: 2, bidCount: 1, expiresAt: Date.now() + 9e6 }, steam)]));
  await page.goto(`${JAR}/market?sort=discount`);
  const names = page.locator('.listing-grid .grid-card-link');
  await expect(names).toHaveCount(2, { timeout: 20_000 });
  await expect(names.first()).toContainText('Skin 1');
  await expect(names.first()).toHaveAttribute('aria-label', /buy now/);
});

test('a watched skin past the 500 cheapest listings shows its copy for sale', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sb_watchlist', '[9001]'));
  await page.route(/\/api\/listings\?/, (r) => {
    const at = Number(new URL(r.request().url()).searchParams.get('offset') || 0);
    return json(r, Array.from({ length: 100 }, (_, i) => row(at + i + 1, 1 + (i % 40), 1)));
  });
  const dear = row(7777, 9001, 88);
  await page.route(/\/api\/items\/batch/, (r) => json(r, [dear.item]));
  await page.route(/\/api\/listings\/item\/9001/, (r) => json(r, [dear]));
  await page.goto(`${JAR}/watchlist`);
  const link = page.locator('.grid-card-link', { hasText: 'Skin 9001' });
  await expect(link).toHaveAttribute('aria-label', /buy now.*88/, { timeout: 20_000 });
});

test('the tabs and the results line say the same in every order on the first page', async ({ page }) => {
  let counted = true;
  await page.route(/\/api\/listings\?/, (r) => {
    const q = new URL(r.request().url()).searchParams;
    // Dearest first the page holds mostly jackets, in the other orders mostly hats.
    const items = Array.from({ length: 100 }, (_, i) => row(i + 1, i + 1, 5, { copies: 2 },
      { category: (i < 4) === (q.get('sort') === 'price_desc') ? 'Hats' : 'Jackets' }));
    return json(r, q.get('group') !== 'item' || !counted ? items
      : { items, total: 143, limit: 100, offset: 0, listings: 615, categories: { Hats: 400, Jackets: 215 }, rarities: { Standard: 615 } });
  });
  await page.goto(`${JAR}/market`);
  const meta = page.locator('.results-meta');
  const count = (name) => page.locator('.csfloat-subnav-tab', { hasText: name }).locator('.filter-count');
  const same = async () => {
    await expect(meta).toHaveText('143 items found · 615 listings', { timeout: 20_000 });
    await expect(count('Hats')).toHaveText('400');
    await expect(count('Jackets')).toHaveText('215');
  };
  await same();
  await page.locator('.sort-picker button').first().click();
  await page.getByRole('option', { name: /Price: Low to High/ }).click();
  await expect(page).toHaveURL(/sort=price_asc/);
  await same();
  // An answer without counts: none is shown, rather than the first page's.
  counted = false;
  await page.getByRole('button', { name: 'Refresh listings' }).click();
  await expect(meta).toHaveText('100+ items found · 200+ listings');
  await expect(page.locator('.csfloat-subnav .filter-count')).toHaveCount(0);
});

test('the buy orders do not wear the listings\' filters, which are back with the listings', async ({ page }) => {
  await page.route(/\/api\/listings\?/, (r) => json(r, [row(1, 1, 5, { listingType: 'AUCTION' })]));
  await page.route(/\/api\/buy-orders\/public/, (r) => json(r, []));
  await page.goto(`${JAR}/market?type=AUCTION&deals=1&max=9&category=Hats`);
  const chips = page.locator('.active-filters');
  const count = page.locator('.csfloat-subnav .filter-count');
  await expect(chips).toContainText('Auctions only', { timeout: 20_000 });
  await expect(count).toHaveText('1');
  await page.getByRole('button', { name: 'Buy orders', exact: true }).click();
  await expect(page.getByTestId('market-buy-orders-empty')).toContainText('No open buy orders yet');
  await expect(chips).toHaveText(/^Hats ✕\s*Clear all$/);
  await expect(count).toHaveCount(0);
  await expect(page.locator('.sidebar .deals-chip, .sidebar .price-chip')).toHaveCount(0);
  await page.getByRole('button', { name: 'Buy orders', exact: true }).click();
  await expect(chips).toContainText('Auctions only');
  await expect(chips).toContainText('Deals');
  await expect(count).toHaveText('1');
});

test('"Biggest discount" says so when there is no discount to sort by', async ({ page }) => {
  let deal = false;
  await page.route(/\/api\/listings\?/, (r) => json(r, [
    ...(deal ? [row(4, 4, 8, {}, { steamPrice: 10, steamStale: false })] : []),
    // The auction started at $1 and stands at $9: its card is not the cheapest.
    row(1, 1, 1, { listingType: 'AUCTION', currentBid: 9, bidCount: 2, expiresAt: Date.now() + 9e6 }),
    row(2, 2, 4), row(3, 3, 6)]));
  await page.goto(`${JAR}/market?sort=discount`);
  const note = page.getByText('No Buy Now listing here has a known discount vs Steam. Showing the cheapest first.');
  await expect(note).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.listing-grid .grid-card-link').first()).toContainText('Skin 2');
  await expect(page.locator('.listing-grid .grid-card-link').last()).toContainText('Skin 1');
  deal = true;
  await page.reload();
  await expect(page.locator('.listing-grid .grid-card-link').first()).toContainText('Skin 4', { timeout: 20_000 });
  await expect(note).toHaveCount(0);
});
