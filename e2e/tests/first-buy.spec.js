// @ts-check
const { test, expect } = require('@playwright/test');

// A first purchase with too little money, and what the page says when a
// request, the signal or a cookie fails on the way (2026-12-25).
test.use({ viewport: { width: 390, height: 844 } });

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** The cheapest thing the signed-in user can buy, and the wallet as told by `state`. */
async function shop(page, state) {
  const me = await (await page.request.get('/api/auth/steam/me')).json();
  const real = await (await page.request.get('/api/wallet')).json();
  const rows = await (await page.request.get('/api/listings?sort=price_asc')).json();
  const l = rows.find((r) => r.listingType === 'BUY_NOW' && r.sellerUserId !== me.id && Number(r.price) > 1.5
    // The cheapest of its item: what the page's own Buy button buys.
    && rows.find((x) => x.item.id === r.item.id && x.listingType === 'BUY_NOW').id === r.id);
  await page.route(/\/api\/wallet$/, (r) => r.fulfill(json({ ...real, depositsClosed: null, ...state })));
  const bought = [];
  await page.route(/\/api\/(listings\/\d+\/buy|cart\/checkout)$/, (r) => { bought.push(r.request().url()); return r.fulfill(json({ code: 'STUB', message: 'stub' }, 400)); });
  return { l, price: Number(l.price), bought };
}
const usd = (n) => `$${n.toFixed(2)}`;
const openBuy = async (page, l) => {
  await page.goto(`/item/${l.item.id}`);
  await page.locator('.item-rail-actions-buy').first().click();
  return page.getByRole('dialog', { name: 'Confirm purchase' });
};

test('an empty wallet: the confirm says what is missing, the deposit is filled in, and there is a way back', async ({ page }) => {
  const state = { balance: 0, bidsAmount: 0 };
  const { l, price, bought } = await shop(page, state);
  await page.route(/\/api\/wallet\/deposit$/, (r) => {
    state.balance += Number(r.request().postDataJSON().amount);
    return r.fulfill(json({ live: false, newBalance: state.balance }));
  });
  const dialog = await openBuy(page, l);
  await expect(dialog.getByTestId('buy-confirm-short')).toContainText(`You have $0.00. ${usd(price)} is missing.`);
  await expect(dialog.getByRole('button', { name: /^Confirm purchase|Save trade URL/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: `Add ${usd(price)}` }).click();

  await expect(page).toHaveURL(/\/wallet$/);
  await expect(page.locator('.wallet-amount-input-v2')).toHaveValue(price.toFixed(2));
  const back = page.getByTestId('buy-return');
  await expect(back).toContainText(`${usd(price)} more is needed for ${l.item.name}`);
  await page.locator('.wallet-submit').click();
  await expect(back).toContainText(`You now have enough for ${l.item.name}. It has not been bought yet.`);
  const link = back.getByRole('link', { name: 'Go back and finish buying' });
  await expect(link).toBeFocused();
  await expect(link).toBeInViewport();
  await link.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/item/${l.item.id}(\\?|$)`));
  // The confirm opens again by itself, and only asks.
  await expect(page.getByTestId('buy-confirm-balance')).toContainText(`Your balance: ${usd(price)}`);
  await expect(page.getByRole('dialog', { name: 'Confirm purchase' }).getByRole('button', { name: /^Confirm purchase/ })).toBeEnabled();
  expect(bought).toEqual([]);
  await page.goto('/wallet');
  await expect(page.locator('.wallet-hero-balance')).toBeVisible();
  await expect(back).toHaveCount(0);
});

test('money held on bids is part of the first amount asked for', async ({ page }) => {
  const { l, price } = await shop(page, { balance: 1, bidsAmount: 0.75 });
  const dialog = await openBuy(page, l);
  await expect(dialog.getByTestId('buy-confirm-short')).toContainText("You have $1.00. $0.75 is held for auctions you're winning");
  await dialog.getByRole('button', { name: `Add ${usd(price - 0.25)}` }).click();
  await expect(page.locator('.wallet-amount-input-v2')).toHaveValue((price - 0.25).toFixed(2));
});

test('where payments are switched off, nothing leads to a deposit form', async ({ page }) => {
  const { l } = await shop(page, { balance: 0, bidsAmount: 0, depositsClosed: 'demo' });
  const dialog = await openBuy(page, l);
  await expect(dialog.getByTestId('buy-confirm-short')).toContainText('Payments are switched off here');
  await expect(dialog.getByRole('button', { name: /^Add|^Confirm/ })).toHaveCount(0);
  await dialog.locator('.cart-confirm-actions').getByRole('button', { name: 'Close' }).click();
  await page.goto('/wallet');
  await expect(page.getByTestId('deposits-closed')).toContainText('Payments are switched off here');
  await expect(page.locator('.wallet-submit')).toHaveCount(0);
});

test('the amount filled in leaves enough after the card fee and the minimum', async ({ page }) => {
  await page.goto('/market');
  const got = await page.evaluate(async () => {
    const { depositFor } = await import('/js/utils.js');
    const w = { feeSchedule: { active: true, depositFeePercent: 2.9, depositFeeFixed: 0.3, minDeposit: 5 } };
    return [depositFor({}, 6.81), depositFor({}, 0.4), depositFor(w, 6.81), depositFor(w, 0.4), depositFor(w, 19.12), depositFor(w, 19.13)];
  });
  // $7.32 - $0.51 = $6.81, and $19.99 - $0.87 = $19.12, as the server counts it.
  expect(got).toEqual(['6.81', '1.00', '7.32', '5.00', '19.99', '20.01']);
});

test('the way back from the wallet to the cart opens its confirm again', async ({ page }) => {
  const state = { balance: 0, bidsAmount: 0 };
  const { l, price, bought } = await shop(page, state);
  await page.addInitScript((c) => { localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:1', '1'); },
    [{ id: l.id, itemId: l.item.id, name: l.item.name, price: l.price, thumb: null, sellerUserId: null }]);
  await page.route(/\/api\/cart$/, (r) => (r.request().method() === 'GET' ? r.fulfill(json([l.id])) : r.fulfill(json({}))));
  await page.goto('/cart');
  await page.locator('.cart-pay').click();
  await page.getByRole('button', { name: `Add ${usd(price)}` }).click();
  await expect(page).toHaveURL(/\/wallet$/);
  state.balance = price;
  await page.evaluate(() => window.dispatchEvent(new Event('sb:wallet-changed')));
  await page.getByRole('link', { name: 'Go back and finish buying' }).click();
  await expect(page).toHaveURL(/\/cart$/);
  await expect(page.getByRole('button', { name: `Confirm · ${usd(price)}` })).toBeEnabled();
  expect(bought).toEqual([]);
  // Once: closed, it stays closed.
  await page.locator('.cart-confirm-actions').getByRole('button', { name: 'Cancel' }).click();
  await page.waitForTimeout(500);
  await expect(page.getByRole('dialog', { name: 'Confirm purchase' })).toHaveCount(0);
});

test('back from Stripe on a top-up for an item lands on the way back to it', async ({ page }) => {
  const me = await (await page.request.get('/api/auth/steam/me')).json();
  await shop(page, { balance: 50, bidsAmount: 0 });
  await page.route(/\/api\/wallet\/confirm-deposit/, (r) => r.fulfill(json({ newBalance: 50 })));
  await page.addInitScript((uid) => sessionStorage.setItem('sb_buy_return', JSON.stringify({ href: '/item/4', label: 'Stub Hat', price: 6.81, uid, at: Date.now() })), me.id);
  await page.goto('/?deposit=success&session_id=cs_test_stub');
  await expect(page).toHaveURL(/\/wallet$/);
  await expect(page.getByTestId('buy-return')).toContainText('You now have enough for Stub Hat');
});

for (const [name, path, open, failed, there] of /** @type {[string, string, (p: any) => Promise<any>, RegExp, string][]} */ ([
  ['an item', '/market', (p) => p.evaluate(async () => (await import('/js/router.js')).navigate('/item/4')), /Couldn't load this item/, 'h1.modal-name'],
  ['the trades list', '/profile/personal', (p) => p.evaluate(async () => (await import('/js/router.js')).navigate('/profile/trades')), /Couldn.t load your trades/, '.trade-row, .empty-inline:not([role=alert])'],
])) {
  test(`${name} opened without a signal loads by itself when it returns`, async ({ page, context }) => {
    await page.goto(path);
    await page.waitForTimeout(1500);
    await context.setOffline(true);
    await open(page);
    await expect(page.getByText(failed)).toBeVisible({ timeout: 15_000 });
    await context.setOffline(false);
    await expect(page.getByText(failed)).toHaveCount(0, { timeout: 12_000 });
    await expect(page.locator(there).first()).toBeVisible();
  });
}

test('the market catching up by itself leaves the reader in the search box', async ({ page, context }) => {
  await page.route(/\/api\/listings\?/, (r) => r.abort());
  await page.goto('/market');
  const retry = page.getByRole('button', { name: 'Retry', exact: true }).first();
  await expect(retry).toBeVisible({ timeout: 15_000 });
  const box = page.locator('input[type="search"]:visible, input[type="text"]:visible').first();
  await box.focus();
  await context.setOffline(true);
  await page.unroute(/\/api\/listings\?/);
  await context.setOffline(false);
  await expect(retry).toHaveCount(0, { timeout: 12_000 });
  await expect(box).toBeFocused();
});

test('one failed purchase does not call the whole site down', async ({ page }) => {
  const { l } = await shop(page, { balance: 5000, bidsAmount: 0 });
  await page.goto(`/item/${l.item.id}`);
  await page.route(/\/api\/listings\/\d+\/buy$/, (r) => r.fulfill(json({ code: 'STUB_DOWN', message: 'x' }, 503)));
  const asked = page.waitForResponse(/\/api\/ready/);
  await page.evaluate(async () => { (await import('/js/api.js')).buyListing(1, 1); });
  await asked;
  // Seen for as long as it could have been painted, not only at the end.
  for (let i = 0; i < 10; i++) {
    expect(await page.getByText(/temporarily unavailable/).count()).toBe(0);
    await page.waitForTimeout(100);
  }
});

test('a cart bought in part names the item left out, why, and that it was not charged', async ({ page }) => {
  const rows = (await (await page.request.get('/api/listings?sort=price_asc')).json()).filter((r) => r.listingType === 'BUY_NOW' && r.sellerUserId !== 1).slice(0, 2);
  await page.request.get('/api/wallet');
  await page.addInitScript((c) => { localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:1', '1'); },
    rows.map((r) => ({ id: r.id, itemId: r.item.id, name: r.item.name, price: r.price, thumb: null, sellerUserId: null })));
  await page.route(/\/api\/cart$/, (r) => (r.request().method() === 'GET' ? r.fulfill(json(rows.map((x) => x.id))) : r.fulfill(json({}))));
  await shop(page, { balance: 5000, bidsAmount: 0 });
  await page.route(/\/api\/cart\/checkout$/, (r) => r.fulfill(json({ successful: 1, failed: 1, results: [
    { listingId: rows[0].id, status: 'OK' },
    { listingId: rows[1].id, status: 'FAILED', code: 'PRICE_CHANGED', expected: 3.1, actual: 3.6, error: 'x' }] })));
  await page.goto('/cart');
  await page.locator('.cart-pay').click();
  await page.getByRole('button', { name: /^Confirm ·/ }).click();
  const toast = page.locator('.sale-toast');
  await expect(toast).toContainText('Bought 1 item');
  await expect(toast).toContainText(`"${rows[1].item.name}" was not bought: its price changed from $3.10 to $3.60. You were not charged for it.`);
  await expect(toast).not.toContainText('failed');
});

test('a cart row nobody could confirm is not called bought, nor free', async ({ page }) => {
  const row = (await (await page.request.get('/api/listings?sort=price_asc')).json()).find((r) => r.listingType === 'BUY_NOW' && r.sellerUserId !== 1);
  await page.request.get('/api/wallet');
  await page.addInitScript((c) => { localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:1', '1'); },
    [{ id: row.id, itemId: row.item.id, name: row.item.name, price: row.price, thumb: null, sellerUserId: row.sellerUserId }]);
  await page.route(/\/api\/cart$/, (r) => (r.request().method() === 'GET' ? r.fulfill(json([row.id])) : r.fulfill(json({}))));
  await shop(page, { balance: 5000, bidsAmount: 0 });
  await page.route(/\/api\/cart\/checkout$/, (r) => r.fulfill(json({ successful: 0, failed: 0, unknown: 1, results: [
    { listingId: row.id, status: 'UNKNOWN', code: 'REQUEST_UNKNOWN', error: 'x' }] })));
  await page.goto('/cart');
  await page.locator('.cart-pay').click();
  await page.getByRole('button', { name: /^Confirm ·/ }).click();
  const toast = page.locator('.sale-toast');
  await expect(toast).toContainText(`We could not confirm "${row.item.name}", so you may have been charged. Check Trades`);
  await expect(toast).not.toContainText('You were not charged');
  await expect(toast).not.toContainText('Bought');
  await expect(page).toHaveURL(/\/cart$/);
});

test('cookies cleared while the page is open: the next action still works', async ({ page }) => {
  await page.goto('/market');
  const sent = [];
  page.on('response', (r) => { if (/\/api\/watchlist\/4$/.test(r.url())) sent.push(r.status()); });
  const res = await page.evaluate(async () => {
    const { starItem } = await import('/js/api.js');
    document.cookie = 'sbox_csrf=; Max-Age=0; Path=/';
    return starItem(4);
  });
  expect(res.code).toBeUndefined();
  expect(sent[0]).toBe(403);
  expect(sent).toHaveLength(2);
});

test('a session that ended with the confirm open closes it and says so', async ({ page }) => {
  const { l } = await shop(page, { balance: 5000, bidsAmount: 0 });
  const dialog = await openBuy(page, l);
  await expect(dialog).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('sb:session-expired')));
  await expect(page.getByText(/Your session expired/)).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test('the cart asks for what is missing, held money included, and leads back to the cart', async ({ page }) => {
  const { l, price } = await shop(page, { balance: 1, bidsAmount: 0.75 });
  await page.addInitScript((c) => { localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:1', '1'); },
    [{ id: l.id, itemId: l.item.id, name: l.item.name, price: l.price, thumb: null, sellerUserId: null }]);
  await page.route(/\/api\/cart$/, (r) => (r.request().method() === 'GET' ? r.fulfill(json([l.id])) : r.fulfill(json({}))));
  await page.goto('/cart');
  await page.locator('.cart-pay').click();
  await page.getByRole('button', { name: `Add ${usd(price - 0.25)}` }).click();
  await expect(page.locator('.wallet-amount-input-v2')).toHaveValue((price - 0.25).toFixed(2));
  await page.getByRole('link', { name: 'Back to your cart' }).click();
  await expect(page).toHaveURL(/\/cart$/);
});

test('an item added just before the page was left is still in the cart, and is sent again', async ({ page }) => {
  await page.goto('/market');
  const l = (await (await page.request.get('/api/listings?sort=price_asc')).json()).find((r) => r.listingType === 'BUY_NOW' && r.sellerUserId !== 1);
  await page.evaluate(async () => { await (await import('/js/api.js')).clearServerCart(); localStorage.setItem('sb_cart', '[]'); });
  await page.goto(`/item/${l.item.id}`);
  // Every try from the item page is lost, however often it asks again; only
  // the next page gets through.
  let lost = 0;
  await page.route(/\/api\/cart\/\d+$/, (r) => {
    if (new URL(r.request().frame().url()).pathname === '/cart') return r.fallback();
    lost++;
    return r.abort();
  });
  await page.locator('.item-rail-actions-cart').first().click();
  await expect.poll(() => lost).toBeGreaterThan(0);
  expect(await (await page.request.get('/api/cart')).json()).toHaveLength(0);
  const again = page.waitForResponse((r) => /\/api\/cart\/\d+$/.test(r.url()) && r.request().method() === 'POST');
  await page.goto('/cart');
  expect((await again).ok()).toBe(true);
  await expect(page.locator('.cart-row')).toHaveCount(1);
  expect(await (await page.request.get('/api/cart')).json()).toHaveLength(1);
  await page.evaluate(async () => { await (await import('/js/api.js')).clearServerCart(); localStorage.setItem('sb_cart', '[]'); });
});

test('a dialog that opens late does not take focus from the button already reached', async ({ page }) => {
  await page.addInitScript(() => {
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => (window.__slow ? setTimeout(() => cb(performance.now()), 400) : raf(cb));
  });
  await page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill(json([{
    id: 9001, listingId: 1, itemId: 1, itemName: 'Stub Hat', buyerUserId: 1, sellerUserId: 999, state: 'PENDING_BUYER_CONFIRM',
    price: 1.5, feeAmount: 0.03, createdAt: Date.now(), updatedAt: Date.now(), sentAt: Date.now(), expiresAt: Date.now() + 86_400_000,
    unreadCount: 0, counterpartyName: 'StubSeller' }])));
  await page.goto('/profile/trades');
  const open = page.getByRole('button', { name: /Confirm receipt/ });
  await expect(open).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => { /** @type {any} */ (window).__slow = true; });
  await open.press('Enter');
  const release = page.getByRole('button', { name: 'Release funds' });
  await release.focus();
  await page.waitForTimeout(700);
  await expect(release).toBeFocused();
});
