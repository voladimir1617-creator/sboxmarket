// @ts-check
// Money that moves while the page is open, and what a charge is called when
// prices show in another currency (2026-12-26).
const { test, expect } = require('@playwright/test');
const { answer, questionText } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const euros = (page) => page.addInitScript(() => localStorage.setItem('sb_currency', 'EUR'));

async function signedIn(page, balance = 100) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/auth/steam/login*', (r) => r.abort());
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance, bidsAmount: 0 })));
}
/** The catalogue as the server has it; everything of the account is stubbed. */
const realCatalogue = (page) => page.route(/\/api\/(listings|items)/, (r) => r.continue());

for (const muted of [false, true]) {
  test(`a buy order that fills by itself refreshes the balance and the orders${muted ? ', with trades muted' : ''}`, async ({ page }) => {
    await signedIn(page);
    if (muted) await page.addInitScript(() => localStorage.setItem('sb_mute_kinds', '["TRADES"]'));
    let filled = false;
    let other = false;
    let walletReads = 0;
    let rowReads = 0;
    const rows = () => [
      ...(filled ? [{ id: 52, kind: 'TRADE_OPENED', title: 'Buy order auto-filled · Red Hat', createdAt: Date.now(), read: false }] : []),
      ...(other ? [{ id: 51, kind: 'OFFER_RECEIVED', title: 'New offer', createdAt: Date.now(), read: false }] : []),
      { id: 50, kind: 'WELCOME', title: 'Welcome', createdAt: Date.now(), read: false }];
    await page.route('**/api/wallet', (r) => { walletReads++; return r.fulfill(json({ balance: filled ? 92.28 : 100, bidsAmount: 0 })); });
    await page.route(/\/api\/notifications(\?.*)?$/, (r) => { rowReads++; return r.fulfill(json({ items: rows(), unread: rows().length })); });
    await page.route('**/api/notifications/unread-count', (r) => r.fulfill(json({ unread: rows().length })));
    await page.route(/\/api\/buy-orders(\?.*)?$/, (r) => r.fulfill(json([{ id: 7, itemId: 5, itemName: filled ? 'Red Hat, one left' : 'Red Hat, two left',
      maxPrice: 8, quantity: filled ? 1 : 2, originalQuantity: 2, status: 'ACTIVE', createdAt: Date.now(), updatedAt: Date.now() }])));
    await page.clock.install();
    await page.goto('/buy-orders');
    await expect(page.getByText('Red Hat, two left').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('nav').first()).toContainText('$100.00');

    // Nothing new, or news without money: the wallet is not read again.
    const before = walletReads;
    await page.clock.runFor(26_000);
    other = true;
    await page.clock.runFor(26_000);
    if (!muted) await expect.poll(() => rowReads).toBe(1);
    expect(walletReads).toBe(before);

    filled = true;
    await page.clock.runFor(26_000);
    await expect(page.locator('nav').first()).toContainText('$92.28');
    await expect(page.getByText('Red Hat, one left').first()).toBeVisible();
  });
}

test('the bell and the Notifications page show the same mark for each kind', async ({ page }) => {
  await signedIn(page);
  const kinds = ['OFFER_RECEIVED', 'TRADE_MESSAGE', 'ADMIN_MESSAGE', 'TRADE_OPENED', 'AUCTION_LEADING', 'TRADE_PROTECTED', 'TICKET_CLOSED', 'SECURITY_ALERT'];
  const items = kinds.map((kind, i) => ({ id: 90 - i, kind, title: `Row ${kind}`, createdAt: Date.now() - i * 1000, read: false }));
  await page.route(/\/api\/notifications(\?.*)?$/, (r) => r.fulfill(json({ items, unread: 8 })));
  await page.route('**/api/notifications/unread-count', (r) => r.fulfill(json({ unread: 8 })));
  await page.goto('/notifications');
  const feed = page.locator('.notif-feed-icon');
  await expect(feed).toHaveCount(8, { timeout: 20_000 });
  await page.locator('nav').getByRole('button', { name: /^Notifications/ }).first().click();
  const bell = page.locator('.notif-dropdown .notif-icon');
  await expect(bell).toHaveCount(8);
  const marks = await bell.allInnerTexts();
  expect(marks).toEqual(await feed.allInnerTexts());
  expect(marks[0]).toBe('⇆');
  for (const m of marks) expect(['"', '•', '']).not.toContain(m.trim());
});

test('in euros, accepting a counter names the dollars charged', async ({ page }) => {
  await signedIn(page, 2000);
  await euros(page);
  await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([])));
  await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([{ id: 41, listingId: 9, itemId: 5, itemName: 'Red Hat',
    amount: '0.95', askingPrice: '1.50', status: 'PENDING', author: 'SELLER', createdAt: Date.now() }])));
  await page.goto('/offers/outgoing');
  await page.getByRole('button', { name: '✓ Accept', exact: true }).click({ timeout: 20_000 });
  const said = await questionText(page);
  expect(said).toContain('Charged to your wallet €0.87');
  expect(said).toContain('You pay $0.95 USD.');
  await answer(page, 'Not now');
});

test('in euros, auction Buy Now names the dollars charged', async ({ page }) => {
  await signedIn(page);
  await realCatalogue(page);
  await euros(page);
  const all = await (await page.request.get('/api/listings?limit=100')).json();
  const base = all.find((l) => l.listingType === 'AUCTION' && l.status === 'ACTIVE');
  test.skip(!base, 'no live auction in this data');
  const a = { ...base, price: 4.8, currentBid: null, bidCount: 0, buyNowPrice: 5, sellerUserId: 99 };
  await page.route(`**/api/listings/${base.id}`, (r) => r.fulfill(json(a)));
  await page.route(`**/api/listings/item/${base.item.id}*`, (r) => r.fulfill(json([a])));
  await page.route(`**/api/bids/listing/${base.id}*`, (r) => r.fulfill(json([])));
  await page.goto(`/item/${base.item.id}`);
  await page.locator('button.buy-btn', { hasText: /Buy Now/i }).first().click({ timeout: 20_000 });
  const said = await questionText(page);
  expect(said).toContain('Charged to your wallet €4.60');
  expect(said).toContain('You pay $5.00 USD.');
});

test('the cart confirm names the dollars, and the total leaves out an item that sold meanwhile', async ({ page }) => {
  await signedIn(page, 5000);
  await realCatalogue(page);
  await euros(page);
  const rows = (await (await page.request.get('/api/listings?sort=price_asc')).json()).filter((r) => r.listingType === 'BUY_NOW').slice(0, 2);
  const cents = rows.map((r) => Math.round(r.price * 100));
  const usd = (c) => `$${(c / 100).toFixed(2)}`;
  await page.addInitScript((c) => { localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:1', '1'); },
    rows.map((r) => ({ id: r.id, itemId: r.item.id, name: r.item.name, price: r.price, thumb: null, sellerUserId: null })));
  await page.route(/\/api\/cart$/, (r) => r.fulfill(json(rows.map((x) => x.id))));
  // The first item was sold; the second hit a passing fault and stays buyable.
  await page.route(/\/api\/cart\/checkout$/, (r) => r.fulfill(json({ successful: 0, failed: 2, results: [
    { listingId: rows[0].id, status: 'FAILED', code: 'LISTING_NOT_AVAILABLE', error: 'x' },
    { listingId: rows[1].id, status: 'FAILED', code: 'BUSY', error: 'busy' }] })));
  await page.goto('/cart');
  const summary = page.locator('.cart-summary');
  await expect(summary).toContainText(`You pay ${usd(cents[0] + cents[1])} USD.`, { timeout: 20_000 });
  await page.getByRole('button', { name: /^Checkout ·/ }).click();
  await expect(page.getByTestId('cart-confirm-approx')).toContainText(`You pay ${usd(cents[0] + cents[1])} USD.`);
  await page.getByRole('button', { name: /^Confirm ·/ }).click();
  await expect(page.getByRole('button', { name: 'Remove unavailable' })).toBeVisible();
  await expect(summary).toContainText(`You pay ${usd(cents[1])} USD.`);
});
