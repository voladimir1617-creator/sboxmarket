// @ts-check
const { test, expect } = require('@playwright/test');

// Round 40: one word per sum on My Stall, no price of the viewer's own copy as
// something to buy, and a profile that shows a seller their sales.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Owner', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdEFGH' };
const DAY = 86_400_000;
const HAT = { id: 5, name: 'Wizard Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 21, supply: 2, totalSold: 0, isListed: true };
const copy = (id, price, more = {}) => ({ id, price, listingType: 'BUY_NOW', status: 'ACTIVE', sellerName: 's', sellerUserId: 90, listedAt: Date.now(), item: HAT, ...more });
const MINE = copy(11, 21, { sellerUserId: 1 }), THEIRS = copy(12, 1350);
const AUCTION = copy(13, 4, { listingType: 'AUCTION', currentBid: 4, bidCount: 1, sellerUserId: 91, expiresAt: Date.now() + DAY });

async function stub(page, routes = {}) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => {
    const path = new URL(r.request().url()).pathname;
    return r.fulfill(json(path in routes ? routes[path] : {}));
  });
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}

test('My Stall calls all unfinished sales "in escrow", and says what of the balance backs bids', async ({ page }) => {
  await stub(page, {
    '/api/wallet': { id: 1, balance: 18409.95, withdrawableNow: 18409.95, bidsAmount: 2471.83, currency: 'USD' },
    '/api/listings/my-stall': [MINE],
    '/api/wallet/payouts': { available: 18409.95, held: 0, onBids: 0, balance: 18409.95, pending: { amount: 13647.76, count: 5 }, onHold: { amount: 32.44, count: 1 },
      inFlight: { amount: 0, count: 0 }, paidOut: { amount: 0, count: 0 }, history: [], cashoutReady: true },
  });
  await page.goto('/me/stall');
  const card = page.getByTestId('seller-payouts');
  await expect(card.locator('p')).toHaveText('$18,409.95 ready to withdraw Also $13,680.20 in escrow, $32.44 of it in dispute.', { timeout: 20_000 });
  await card.getByRole('button', { name: 'Payout details' }).click();
  await expect(card.locator('[data-kind="pending"]')).toHaveText('In escrow$13,680.206 open sales · $32.44 of it in dispute');
  await expect(card.locator('[data-kind="available"]')).toContainText('Ready to cash out · $2,471.83 of it backs your bids');
});

const watch = async (page, listings, snap) => {
  await page.addInitScript((s) => { try { localStorage.setItem('sb_watchlist', '[5]'); if (s) localStorage.setItem('sb_watchlist_snap', JSON.stringify(s)); } catch (_) {} }, snap);
  await stub(page, { '/api/watchlist': [5], '/api/items/batch': [HAT], '/api/listings': listings,
    '/api/watchlist/alerts': [{ id: 1, itemId: 5, targetPrice: 10, status: 'ACTIVE' }] });
  await page.goto('/watchlist');
};

test('the watchlist card and its alert name the same copy, never the viewer\'s own', async ({ page }) => {
  await watch(page, [MINE, THEIRS], { 5: 21 });
  const card = page.locator('.wl-cell');
  await expect(card).toContainText('$1,350.00', { timeout: 20_000 });
  await expect(card).not.toContainText('$21.00');
  await expect(card.locator('.watchlist-delta')).toHaveCount(0);
  await expect(page.locator('.wl-alert-row')).toContainText('buy now from $1,350.00');
});

test('an own copy with no other on sale still shows, marked as theirs', async ({ page }) => {
  await watch(page, [MINE]);
  await expect(page.locator('.wl-cell')).toContainText('Your listing', { timeout: 20_000 });
  await expect(page.locator('.wl-alert-row')).toContainText('only your own listing');
});

for (const [name, rows, words] of /** @type {[string, any[], string][]} */ ([
  ['another copy', [MINE, THEIRS, AUCTION], 'the $1,350.00 copy you can buy now.'],
  ['no other copy', [MINE, AUCTION], 'your own $21.00 copy.'],
])) {
  test(`the owner's item page does not offer their own copy: ${name}`, async ({ page }) => {
    await stub(page, { '/api/items/5': HAT, '/api/listings/item/5': rows, '/api/listings': rows });
    await page.goto('/item/5');
    await expect(page.locator('[data-auction-panel]')).toContainText('Bids here do not change ' + words, { timeout: 20_000 });
  });
}

for (const [name, rows, words] of /** @type {[string, any[], string][]} */ ([
  ['another copy', [MINE, THEIRS], 'Cheapest now · $1,350.00'],
  ['no other copy', [MINE], 'Only your own copy is on sale'],
])) {
  test(`a new buy order does not call the viewer's own copy the cheapest: ${name}`, async ({ page }) => {
    await stub(page, { '/api/buy-orders': [], '/api/database': { items: [HAT], total: 1 }, '/api/listings/item/5': rows, '/api/listings': rows });
    await page.goto('/buy-orders');
    await page.getByRole('button', { name: '+ Create Buy Order' }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: /^Pick Wizard Hat/ }).click();
    await expect(page.locator('.buyorder-picked')).toContainText(words);
    await expect(page.locator('.buyorder-picked strong:visible')).toHaveCount(words.includes('$') ? 1 : 0);
  });
}

test('a profile with sales and no purchases shows the last sales, and the menu has My Stall', async ({ page }) => {
  const sale = (id, itemName, state) => ({ id, listingId: id, itemId: id, itemName, buyerUserId: 9, sellerUserId: 1, counterpartyName: 'dave', price: 10, feeAmount: 0.2, state, createdAt: Date.now() - id * 1000 });
  await stub(page, { '/api/wallet': { id: 1, balance: 5, currency: 'USD' }, '/api/wallet/transactions': [],
    '/api/trades': [sale(1, 'Red Cap', 'PENDING_BUYER_CONFIRM'), sale(2, 'Blue Cap', 'VERIFIED'), sale(3, 'Lost Cap', 'CANCELLED')],
    '/api/offers/counts': { incomingPending: 0, countersAwaiting: 0 },
    '/api/profile/me': { user: ME, stats: {}, accountStanding: { state: 'good', label: 'Good' } } });
  await page.goto('/profile');
  const main = page.getByRole('tabpanel', { name: 'Overview' });
  await expect(main.getByRole('heading', { name: 'Last sales' })).toBeVisible({ timeout: 20_000 });
  await expect(main).not.toContainText('Nothing bought yet');
  await expect(main.getByRole('link', { name: /Red Cap.*to dave · in escrow.*You get \$9\.80/ })).toHaveAttribute('href', '/item/1');
  await expect(main.getByRole('link', { name: /Blue Cap/ })).not.toContainText('in escrow');
  await expect(main).not.toContainText('Lost Cap');
  await expect(main.getByRole('link', { name: 'All sales' })).toHaveAttribute('href', '/me/stall/sold');
  await expect(page.getByRole('navigation', { name: 'Account' }).getByRole('link', { name: 'My Stall' })).toHaveAttribute('href', '/me/stall');
});

test('Sold gives each sum once, and the picked dates their own', async ({ page }) => {
  await stub(page, { '/api/listings/my-stall': [], '/api/listings/my-stall/sold': [1, 2].map((id) => ({ id, price: 10, status: 'SOLD', soldAt: Date.now() - id * DAY, item: HAT })),
    '/api/listings/my-stall/earnings': { soldLifetime: 2, lifetimeRevenue: 20, lifetimeFees: 0.2, sold30d: 2, revenue30d: 20, soldOpen: 1 } });
  await page.goto('/me/stall/sold');
  await expect(page.getByText('30d gross')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.mystall-sold-label')).toHaveCount(0);
  await expect(page.locator('.mystall-sold-hint')).toHaveCount(0);
  await expect(page.getByText('Fees on finished sales: ')).toBeVisible();
  await expect(page.locator('[data-stat="sold-open"]')).toHaveText('1 sale is still open. Your public stall shows a sale once it is complete.');
  await expect(page.getByText('$20.00', { exact: true })).toHaveCount(1);
  await expect(page.getByText(/Lifetime|Past 7d/)).toHaveCount(0);
  await page.getByLabel('Date range start').fill('2020-01-01');
  await expect(page.locator('.mystall-sold-label')).toHaveText('Gross · last 2 sales');
});
