// @ts-check
const { test, expect } = require('@playwright/test');

// Round 12: figures that named the same thing with two numbers. Everything is
// stubbed, so nothing on the server changes.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Figures Tester', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdEFGH' };
const DAY = 86_400_000;
const hat = (id, name, lowestPrice, more = {}) => ({ id, name, rarity: 'Standard', category: 'Hats', lowestPrice, supply: 1, totalSold: 0, isListed: true, ...more });
const auction = (id, item, price, currentBid) => ({ id, price, currentBid, bidCount: currentBid ? 3 : 0, listingType: 'AUCTION', status: 'ACTIVE',
  sellerName: 's', sellerUserId: 90, listedAt: Date.now(), expiresAt: Date.now() + DAY, item });
const buyNow = (id, item, price) => ({ id, price, listingType: 'BUY_NOW', status: 'ACTIVE', sellerName: 's', sellerUserId: 90, listedAt: Date.now(), item });

async function stub(page, { me, currency, routes = {} } = {}) {
  await page.addInitScript((c) => {
    try { localStorage.setItem('sb_cookie_consent', 'all'); if (c) localStorage.setItem('sb_currency', c); } catch (_) {}
  }, currency);
  await page.route('**/api/**', (r) => {
    const path = new URL(r.request().url()).pathname;
    return r.fulfill(json(path in routes ? routes[path] : {}));
  });
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(me || { signedIn: false })));
}

test('a bid is called a bid on the market, and a Buy Now price is not', async ({ page }) => {
  await stub(page, { routes: { '/api/listings': [auction(1, hat(1, 'Led Hat', 4), 2, 3), auction(2, hat(2, 'Fresh Hat', 4), 2), buyNow(3, hat(3, 'Plain Hat', 5), 5)] } });
  await page.goto('/market');
  const price = (name) => page.locator('.grid-card', { hasText: name }).locator('.grid-price');
  await expect(price('Led Hat')).toHaveText(/^Bid \$3\.00/, { timeout: 20_000 });
  await expect(price('Fresh Hat')).toHaveText(/^Starting bid \$2\.00/);
  await expect(price('Plain Hat')).toHaveText(/^\$5\.00/);
});

test('the Database marks the price of an item that is only up for auction', async ({ page }) => {
  await stub(page, { routes: { '/api/database': { items: [hat(1, 'Auction Hat', 0.75, { priceIsBid: true }), hat(2, 'Shop Hat', 0.46)], total: 2, limit: 50, offset: 0, indexed: 2 } } });
  await page.goto('/db');
  const row = (name) => page.locator('tr.db-row', { hasText: name });
  await expect(row('Auction Hat')).toContainText('Bid $0.75', { timeout: 20_000 });
  await expect(row('Shop Hat')).toContainText('$0.46');
  await expect(row('Shop Hat')).not.toContainText('Bid');
});

test('Active Bids shows what the wallet holds: the cap, not only the bid', async ({ page }) => {
  const bid = (id, amount, maxAmount, status) => ({ id, listingId: id, itemName: 'Hat ' + id, amount, maxAmount, status, kind: maxAmount ? 'AUTO' : 'MANUAL', listingCurrentBid: amount, listingExpiresAt: Date.now() + DAY });
  await stub(page, { me: ME });
  await page.goto('/faq');
  // The figures of the report: $58.48 of bids, $61.48 held.
  const held = await page.evaluate(async (rows) => (await import('/js/utils.js')).heldOnBids(rows),
    [bid(1, 2.25, 5.25, 'WINNING'), bid(2, 55.43, null, 'WINNING'), bid(3, 0.8, null, 'WINNING'), bid(4, 5.72, 9, 'OUTBID')]);
  expect(held).toBeCloseTo(61.48, 2);
});

test('My Stall names what a payout still needs', async ({ page }) => {
  await stub(page);
  await page.goto('/faq');
  const line = (p, verified) => page.evaluate(async ([q, v]) => (await import('/js/seller-payouts.js')).nextPayoutLine(q, Date.now(), v).text, [p, verified]);
  expect(await line({ available: 5, cashoutReady: true }, false)).toBe('Verify your email first, then request a payout.');
  expect(await line({ available: 5, cashoutReady: false }, true)).toBe('Set up cash-out first, then request a payout.');
  expect(await line({ available: 5, cashoutReady: true }, true)).toBe('You can request a payout now.');
});

test('Profile shows a sale in escrow beside the sales already received', async ({ page }) => {
  await stub(page, { me: ME, routes: { '/api/profile/me': { user: ME, stats: { totalSold: 0, salesInEscrow: 0.66, totalPurchased: 3.36, net: -3.36 }, portfolio: { totalValue: 4 } } } });
  await page.goto('/profile');
  await expect(page.locator('.profile-facts > div', { hasText: 'In escrow, items you sold' })).toContainText('$0.66', { timeout: 20_000 });
  await expect(page.locator('.profile-facts > div', { hasText: 'Sales received' })).toContainText('$0.00');
});

for (const [has, name] of [[false, 'hidden'], [true, 'shown']]) {
  test(`Top Deals is ${name} when the market has ${has ? 'one' : 'none'}`, async ({ page }) => {
    await stub(page, { routes: { '/api/listings': [buyNow(3, hat(3, 'Plain Hat', 5), 5)] } });
    let asked = false;
    await page.route(/\/api\/listings\?discount=10&limit=1$/, (r) => { asked = true; return r.fulfill(json({ items: has ? [buyNow(3, hat(3, 'Plain Hat', 5), 5)] : [], total: has ? 1 : 0 })); });
    await page.goto('/');
    const rail = page.locator('.csfloat-home-rail');
    await expect(rail.getByRole('link', { name: 'Newest Items' })).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => asked).toBe(true);
    await expect(rail.getByRole('link', { name: 'Top Deals' })).toHaveCount(has ? 1 : 0);
  });
}

test('a filter that finds nothing leads with Clear filters', async ({ page }) => {
  await stub(page, { me: ME, routes: { '/api/listings': [] } });
  await page.goto('/market?discount=50');
  const box = page.locator('.empty-state-actions').first();
  await expect(box.getByRole('button', { name: 'Clear filters' })).toHaveClass(/btn-accent/, { timeout: 20_000 });
  await expect(box.getByRole('link', { name: 'Sell Items' })).toHaveClass(/btn-ghost/);
});

test('the offer box keeps to dollars when prices show in euros', async ({ page }) => {
  const item = hat(7, 'Euro Hat', 10);
  await stub(page, { me: ME, currency: 'EUR', routes: { '/api/items/7': item, '/api/listings/item/7': [buyNow(70, item, 10)], '/api/wallet': { balance: 50, loggedIn: true } } });
  await page.goto('/item/7');
  await page.getByRole('button', { name: 'Make an offer' }).first().click({ timeout: 20_000 });
  const box = page.locator('.item-offer-drawer');
  await box.getByLabel('Offer amount in USD').fill('8');
  await expect(box.locator('.offer-drawer-math')).toContainText('$2.00');
  expect(await box.innerText()).not.toContain('€');
});

test('the Watchlist names an item whose alert was reached, watched or not', async ({ page }) => {
  await stub(page, { me: ME, routes: {
    '/api/listings': [],
    '/api/items/batch': [hat(77, 'Reached Hat', 3)],
    '/api/watchlist/alerts': [{ id: 1, itemId: 77, targetPrice: 4, status: 'FIRED' }],
  } });
  await page.goto('/watchlist');
  await expect(page.locator('.wl-alerts-head')).toContainText('Price reached: Reached Hat', { timeout: 20_000 });
});
