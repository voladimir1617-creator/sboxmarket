// @ts-check
const { test, expect } = require('@playwright/test');

// The account pages as one place: the side menu keeps its counts on every
// page, and the phone layouts do not run one figure into the next.
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const now = Date.now();
const DAY = 86_400_000;

async function signedIn(page) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/trades', (r) => r.fulfill(json([
    { id: 1, state: 'PENDING_SELLER_ACCEPT', sellerUserId: 3, buyerUserId: 9, itemName: 'Hat', price: 1, createdAt: now },
    { id: 2, state: 'PENDING_BUYER_CONFIRM', sellerUserId: 9, buyerUserId: 3, itemName: 'Cap', price: 1, createdAt: now },
    { id: 3, state: 'VERIFIED', sellerUserId: 3, buyerUserId: 9, itemName: 'Boot', price: 1, createdAt: now }])));
  await page.route('**/api/offers/counts', (r) => r.fulfill(json({ incomingPending: 4 })));
  await page.route('**/api/support/tickets', (r) => r.fulfill(json([])));
  await page.route(/\/api\/notifications/, (r) => r.fulfill(json({ items: [], unread: 0 })));
  await page.route('**/api/buy-orders', (r) => r.fulfill(json([
    { id: 5, itemId: 1, itemName: 'Wizard Hat', maxPrice: '3.00', quantity: 1, originalQuantity: 2, status: 'ACTIVE', currentFloor: 4, floorGap: 1, queuePosition: 1, createdAt: now, updatedAt: now }])));
}

for (const path of ['/wallet', '/notifications', '/settings', '/offers', '/buy-orders', '/profile/trades']) {
  test(`the account menu counts trades and offers on ${path}`, async ({ page }) => {
    await signedIn(page);
    await page.goto(path);
    const nav = page.locator('.acct-nav');
    await expect(nav.getByText(/^Trades\s*2$/)).toBeVisible({ timeout: 20_000 });
    await expect(nav.getByText(/^Offers\s*4$/)).toBeVisible();
  });
}

test('phone: held money and totals stand on lines of their own', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  await page.route('**/api/profile/me', (r) => r.fulfill(json({ user: { id: 3 }, stats: { totalSold: 0, salesInEscrow: 0.66, totalPurchased: 3.36, net: -3.36 }, portfolio: { totalValue: 4 } })));
  await page.goto('/profile');
  const rows = page.locator('.profile-facts > div');
  await expect(rows.filter({ hasText: 'In escrow, items you sold' })).toContainText('$0.66', { timeout: 20_000 });
  const boxes = await rows.evaluateAll((l) => l.map((e) => { const [a, b] = [...e.children].map((c) => c.getBoundingClientRect()); return { top: a.top, bottom: a.bottom, clear: b.left - a.right }; }));
  expect(boxes).toHaveLength(7);
  boxes.forEach((b, i) => {
    expect(b.clear).toBeGreaterThan(8);
    if (i) expect(b.top - boxes[i - 1].bottom).toBeGreaterThan(8);
  });
});

test('phone: a buy order shows its price beside the name and its actions in one row', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  await page.goto('/profile/buyorders');
  const row = page.locator('.buyorder-row');
  const y = async (/** @type {import('@playwright/test').Locator} */ l) => { const b = await l.boundingBox(); if (!b) throw new Error('missing'); return b.y; };
  await expect(row.getByText('≤ $3.00')).toBeVisible({ timeout: 20_000 });
  expect(Math.abs(await y(row.getByText('≤ $3.00')) - await y(row.getByText('Wizard Hat')))).toBeLessThan(12);
  const ys = await Promise.all(['Edit', 'Pause', 'Cancel'].map((n) => y(row.getByRole('button', { name: `${n} buy order for Wizard Hat` }))));
  expect(new Set(ys.map(Math.round)).size).toBe(1);
});

test('My Stall counts a long auction in days, as the market does', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([
    { id: 9, price: 1, listingType: 'AUCTION', status: 'ACTIVE', listedAt: now, expiresAt: Date.now() + DAY + 8.5 * 3_600_000, bidCount: 0, item: { id: 1, name: 'Long Hat', category: 'Hats' } }])));
  await page.goto('/me/stall');
  await expect(page.getByText(/ends in 1d 8h/)).toBeVisible({ timeout: 20_000 });
});
