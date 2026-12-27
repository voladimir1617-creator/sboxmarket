// @ts-check
// A sold item leaves the cart for good, a question about money starts on the
// safe button, nothing covers or spills out of a control on a phone, and each
// trade count says what it counts.
const { test, expect } = require('@playwright/test');

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function signedIn(page, { me = ME, meAfter = 0 } = {}) {
  await page.addInitScript(() => localStorage.setItem('sb_cookie_consent', 'all'));
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', async (r) => { await wait(meAfter); await r.fulfill(json(me)); });
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 500, currency: 'USD' })));
  await page.route('**/api/trades', (r) => r.fulfill(json([])));
}

/** A cart of two whose first item is gone; the server keeps its own list. */
async function cartWithOneGone(page) {
  const server = { ids: [71, 72], deleted: /** @type {number[]} */ ([]) };
  const row = (id) => ({ id, itemId: id, name: `Cart Hat ${id}`, price: 2, thumb: null, sellerName: 'dave', sellerUserId: 9 });
  await page.addInitScript((rows) => {
    if (localStorage.getItem('sb_cart_synced:3')) return;
    localStorage.setItem('sb_cart', JSON.stringify(rows));
    localStorage.setItem('sb_cart_synced:3', '1');
  }, [row(71), row(72)]);
  await page.route('**/api/cart', (r) => r.fulfill(json(server.ids)));
  await page.route(/\/api\/cart\/\d+$/, (r) => {
    const id = Number(r.request().url().split('/').pop());
    if (r.request().method() === 'DELETE') { server.deleted.push(id); server.ids = server.ids.filter((x) => x !== id); }
    return r.fulfill(json({ ids: server.ids }));
  });
  await page.route('**/api/listings/check-active', (r) => r.fulfill(json(
    r.request().postDataJSON().ids.map((id) => (id === 71 ? { id, active: false } : { id, active: true, price: 2 })))));
  return server;
}
const gone = (page) => page.locator('.sale-toast').filter({ hasText: '1 item removed' });

for (const meAfter of [0, 1200]) {
  test(`a sold item leaves the cart on a full load, and stays out (account known after ${meAfter} ms)`, async ({ page }) => {
    await signedIn(page, { meAfter });
    const server = await cartWithOneGone(page);
    const synced = page.waitForResponse('**/api/cart');
    await page.goto('/cart');
    await expect(gone(page)).toBeVisible({ timeout: 20_000 });
    await synced;
    await expect.poll(() => server.ids).toEqual([72]);
    await expect(page.locator('.cart-name')).toHaveCount(1);
    await expect(page.locator('.cart-name')).toHaveText(/Cart Hat 72/);
    await expect(page.getByRole('button', { name: /Checkout/i }).first()).toBeEnabled();

    const again = page.waitForResponse('**/api/cart');
    await page.reload();
    await again;
    await expect(page.locator('.cart-name')).toHaveCount(1);
    await page.waitForTimeout(500);
    await expect(gone(page)).toHaveCount(0);
  });
}

test('a phone message leaves the purchase question readable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  const server = await cartWithOneGone(page);
  server.ids = [72];
  await page.goto('/cart');
  await expect(gone(page)).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: /Checkout/i }).first().click();
  const sheet = page.locator('.cart-confirm-panel');
  await expect(sheet).toBeVisible();
  // At its tallest the sheet leaves a tenth of the window above it.
  await sheet.evaluate((el) => { el.style.height = '90dvh'; el.style.animation = 'none'; });
  const toast = await gone(page).boundingBox();
  const head = await page.locator('#cart-confirm-title').boundingBox();
  expect((toast?.y || 0) + (toast?.height || 0)).toBeLessThanOrEqual(head?.y || 0);
  expect(toast?.y).toBeGreaterThanOrEqual(0);
});

/** Enter on the button that asks, then Enter again, as an impatient hand does. */
async function enterTwice(page, button, safe) {
  await button.focus();
  await page.keyboard.press('Enter');
  const box = page.getByRole('alertdialog');
  await expect(box.getByRole('button', { name: safe, exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(box).toHaveCount(0);
}

test('Enter twice does not send a bid above the Buy Now price', async ({ page }) => {
  await signedIn(page);
  const item = { id: 5, name: 'Copy Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 1, isListed: true, supply: 8 };
  const copy = (id, over) => ({ id, status: 'ACTIVE', sellerName: 'dave', sellerUserId: 9, listedAt: Date.now() - 9000, bidCount: 0, item, ...over });
  const rows = [copy(41, { price: 0.2, listingType: 'AUCTION', currentBid: null, expiresAt: Date.now() + 7200_000 }), copy(44, { price: 0.46, listingType: 'BUY_NOW' })];
  let bids = 0;
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/bids/listing/*', (r) => r.fulfill(json([])));
  await page.route('**/api/bids/my-active', (r) => r.fulfill(json([])));
  await page.route('**/api/bids/stream/*', (r) => r.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: replaced\ndata: x\n\n' }));
  await page.route('**/api/bids', (r) => { bids += 1; return r.fulfill(json({ id: 1, status: 'WINNING', amount: 30 })); });
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json(rows)));
  await page.goto('/item/5');
  await page.getByLabel('Bid amount in US dollars').fill('30', { timeout: 20_000 });
  await enterTwice(page, page.locator('[data-auction-panel]').getByRole('button', { name: 'Place Bid' }), 'Go back');
  expect(bids).toBe(0);
});

test("Enter twice does not buy at a seller's counter-offer", async ({ page }) => {
  await signedIn(page);
  let bought = 0;
  await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([])));
  await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([{ id: 41, listingId: 9, itemId: 5, itemName: 'Red Hat', amount: '12.50', askingPrice: '15.00', status: 'PENDING', author: 'SELLER', createdAt: Date.now() }])));
  await page.route('**/api/offers/41/accept', (r) => { bought += 1; return r.fulfill(json({ finalPrice: 12.5 })); });
  await page.goto('/offers/outgoing');
  const accept = page.getByRole('button', { name: '✓ Accept', exact: true });
  await expect(accept).toBeVisible({ timeout: 20_000 });
  await enterTwice(page, accept, 'Not now');
  expect(bought).toBe(0);
});

test('each trade count says what it counts, and the menu and the tab agree', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  const old = Date.now() - 5 * 3600_000;
  const trade = (id, state, at) => ({ id, state, itemName: 'Red Beanie', itemId: 11, price: 5, buyerUserId: 3, sellerUserId: 9, counterpartyName: 'dave', createdAt: at, updatedAt: at });
  await page.route('**/api/trades', (r) => r.fulfill(json([
    trade(1, 'PENDING_BUYER_CONFIRM', old), trade(2, 'PENDING_BUYER_CONFIRM', old), trade(4, 'DISPUTED', old),
    ...Array.from({ length: 10 }, (_, i) => trade(10 + i, 'PENDING_BUYER_CONFIRM', Date.now()))])));
  await page.route('**/api/profile/pending-actions', (r) => r.fulfill(json({ total: 18, sellerTrades: 0, buyerTrades: 12, disputedTrades: 1, incomingOffers: 0, outgoingOffers: 0, offerCounters: 0, unreadChat: 4, pendingReviews: 1 })));
  await page.goto('/market');
  await page.waitForFunction(() => localStorage.getItem('sb_trade_wait'));
  await page.goto('/wallet');
  await expect(page.locator('.pending-trade-nudge')).toContainText('2 trades have waited over 2 hours for you to act', { timeout: 20_000 });
  await expect(page.locator('.acct-nav').getByText(/^Trades\s*12$/)).toBeAttached();
  await page.getByRole('button', { name: /^User menu/ }).click();
  const item = page.locator('.user-menu-item').filter({ hasText: /^\W*(swap_horiz)?\s*Trades/ });
  await expect(item.locator('.filter-count')).toHaveText('12');
  expect(Math.round((await item.locator('.filter-count').boundingBox())?.height ?? 99)).toBeLessThanOrEqual(20);
  await expect(item).toContainText('4 unread messages · 1 dispute · 1 to review');
  // It all fits its row.
  expect(await item.evaluate((n) => n.scrollWidth <= n.clientWidth && n.scrollHeight <= n.clientHeight + 1)).toBe(true);
});

test('the button in the Sell trade URL note holds its words on a phone', async ({ browser, baseURL }) => {
  // A touch screen: its 44px least width is what let the button shrink.
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await signedIn(page, { me: { ...ME, tradeUrl: '' } });
  await page.route('**/api/custody', (r) => r.fulfill(json({ custodial: true })));
  await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ items: [], count: 0, assetCount: 0, lastSyncedAt: Date.now() })));
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/sell');
    const note = page.getByTestId('sell-trade-url-needed');
    const button = note.getByRole('link', { name: 'Open Profile' });
    await expect(button).toBeVisible({ timeout: 20_000 });
    const [box, words] = await button.evaluate((n) => {
      const r = document.createRange();
      r.selectNodeContents(n);
      return [n.getBoundingClientRect(), r.getBoundingClientRect()].map((b) => ({ left: b.left, right: b.right }));
    });
    expect(words.left).toBeGreaterThanOrEqual(box.left);
    expect(words.right).toBeLessThanOrEqual(box.right);
    expect(await note.evaluate((n) => n.scrollWidth <= n.clientWidth)).toBe(true);
  }
  await context.close();
});

test('Enter twice does not hand out a goodwill credit', async ({ page }) => {
  await signedIn(page, { me: { ...ME, role: 'CSR' } });
  await page.route('**/api/csr/check', (r) => r.fulfill(json({ csr: true })));
  await page.route('**/api/csr/users/lookup**', (r) => r.fulfill(json({ matches: [{ id: 7, displayName: 'gail', steamId64: '76561199900000999', role: 'USER', balance: 0, recentTx: [] }] })));
  const sent = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /goodwill|credit/.test(r.url())) sent.push(r.url()); });
  await page.goto('/csr');
  await page.getByRole('tab', { name: /Lookup|Look up|Users/ }).click({ timeout: 20_000 });
  await page.getByLabel(/Look up a user/).fill('#7');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Give goodwill credit to gail' }).click();
  await page.getByLabel(/^Note/).fill('sorry');
  await page.keyboard.press('Enter');
  const box = page.getByRole('alertdialog');
  await expect(box.getByRole('button', { name: "Don't credit" })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(box).toHaveCount(0);
  expect(sent).toEqual([]);
});
