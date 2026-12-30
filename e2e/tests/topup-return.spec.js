// @ts-check
const { test, expect } = require('@playwright/test');

// The way back to a purchase after a top-up, purchases paused by a protection
// claim, and the sold figures after an auction ends (2026-12-27). Every answer
// about money is given here: nothing is bought on the shared server.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** A listing user 1 can buy, a wallet as told by `state`, and a kept way back to `to`. */
async function setup(page, state, to = {}) {
  const me = await (await page.request.get('/api/auth/steam/me')).json();
  const real = await (await page.request.get('/api/wallet')).json();
  const rows = await (await page.request.get('/api/listings?sort=price_asc')).json();
  const l = rows.find((r) => r.listingType === 'BUY_NOW' && r.sellerUserId !== me.id && Number(r.price) > 1.5
    && rows.find((x) => x.item.id === r.item.id && x.listingType === 'BUY_NOW').id === r.id);
  await page.route(/\/api\/wallet$/, (r) => r.fulfill(json({ ...real, depositsClosed: null, bidsAmount: 0, claimHoldCount: 0, disputeHoldCount: 0, ...state })));
  if (to) {
    await page.addInitScript((kept) => {
      if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); sessionStorage.setItem('sb_buy_return', kept); }
    }, JSON.stringify({ href: `/item/${l.item.id}`, label: 'Stub Hat', price: 15, listingId: l.id, uid: me.id, at: Date.now(), ...to }));
  }
  return { l, me };
}
const go = (page, path) => page.evaluate(async (p) => (await import('/js/router.js')).navigate(p), path);
const note = (page) => page.getByTestId('buy-return');
async function walletIsClean(page) {
  await go(page, '/wallet');
  await expect(page.locator('.wallet-amount-input-v2')).toHaveValue('');
  await expect(note(page)).toHaveCount(0);
}

test('buying through the cart ends the top-up reminder', async ({ page }) => {
  const state = { balance: 5 };
  const { l } = await setup(page, state);
  await page.addInitScript((c) => { localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:1', '1'); },
    [{ id: l.id, itemId: l.item.id, name: l.item.name, price: '2.00', thumb: null, sellerUserId: null }]);
  await page.route(/\/api\/cart$/, (r) => (r.request().method() === 'GET' ? r.fulfill(json([l.id])) : r.fulfill(json({}))));
  await page.route(/\/api\/listings\/check-active$/, (r) => r.fulfill(json([{ id: l.id, active: true, price: 2 }])));
  await page.route(/\/api\/cart\/checkout$/, (r) => { state.balance = 3; return r.fulfill(json({ successful: 1, failed: 0, results: [{ listingId: l.id, status: 'OK' }] })); });
  await page.goto('/wallet');
  await expect(note(page)).toContainText('$10.00 more is needed for Stub Hat');
  await go(page, '/cart');
  await page.locator('.cart-pay').click();
  await page.getByRole('button', { name: /^Confirm ·/ }).click();
  await expect(page.locator('.sale-toast')).toContainText('Bought 1 item');
  await walletIsClean(page);
});

for (const path of ['/offers/outgoing', '/profile/offers']) {
  test(`accepting a counter-offer ends the top-up reminder (${path})`, async ({ page }) => {
    const state = { balance: 5 };
    const { l, me } = await setup(page, state);
    await page.route(/\/api\/listings\/check-active$/, (r) => r.fulfill(json([{ id: l.id, active: true, price: 15 }])));
    const offer = { id: 991, listingId: l.id, itemId: l.item.id, itemName: 'Stub Hat', amount: 4, askingPrice: 15, status: 'PENDING', author: 'SELLER',
      buyerUserId: me.id, buyerName: 'me', sellerUserId: 2, sellerName: 'sam', createdAt: Date.now() - 60_000, expiresAt: Date.now() + 86400_000 };
    await page.route(/\/api\/offers\/incoming/, (r) => r.fulfill(json([])));
    await page.route(/\/api\/offers\/outgoing/, (r) => r.fulfill(json([offer])));
    await page.route(/\/api\/offers\/991\/accept$/, (r) => { state.balance = 1; offer.status = 'ACCEPTED'; return r.fulfill(json({ ...offer, finalPrice: 4 })); });
    await page.goto('/wallet');
    await expect(note(page)).toContainText('$10.00 more is needed');
    await go(page, path);
    if (path === '/profile/offers') await page.getByRole('tab', { name: /^(Outgoing|Sent)/ }).click();
    await page.locator('.buy-btn').filter({ hasText: 'Accept' }).click();
    await page.getByRole('alertdialog').locator('.ask-confirm').click();
    await expect(page.getByText(/^Accepted/).first()).toBeVisible();
    await walletIsClean(page);
  });
}

for (const [path, hold, words, link] of [
  ['/offers/outgoing', 'claimHoldCount', 'paused while a protection claim of yours is waiting', 'Open Trades'],
  ['/profile/offers?view=outgoing', 'claimHoldCount', 'paused while a protection claim of yours is waiting', 'Open Trades'],
  ['/offers/outgoing', 'disputeHoldCount', 'paused while a deposit of yours is disputed', 'Open Wallet'],
  ['/profile/offers?view=outgoing', 'disputeHoldCount', 'paused while a deposit of yours is disputed', 'Open Wallet']
]) {
  test(`a counter-offer that can't be accepted during a hold says so before the press (${path}, ${hold})`, async ({ page }) => {
    const state = { balance: 50, [hold]: 1 };
    const { l, me } = await setup(page, state, null);
    const offer = { id: 991, listingId: l.id, itemId: l.item.id, itemName: 'Stub Hat', amount: 4, askingPrice: 15, status: 'PENDING', author: 'SELLER',
      buyerUserId: me.id, buyerName: 'me', sellerUserId: 2, sellerName: 'sam', createdAt: Date.now() - 60_000, expiresAt: Date.now() + 86400_000 };
    const accepted = [];
    await page.route(/\/api\/offers\/incoming/, (r) => r.fulfill(json([])));
    await page.route(/\/api\/offers\/outgoing/, (r) => r.fulfill(json([offer])));
    await page.route(/\/api\/offers\/991\/accept$/, (r) => { accepted.push(1); return r.fulfill(json({ code: 'STUB', message: 'stub' }, 400)); });
    await page.goto(path);
    const accept = page.locator('.buy-btn').filter({ hasText: 'Accept' });
    await expect(accept).toBeVisible();
    await expect(page.getByTestId('counter-paused')).toContainText(words);
    await expect(page.getByTestId('counter-paused').getByRole('link')).toHaveText(link);
    await accept.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText("You can't accept this counter-offer yet");
    await dialog.locator('.ask-confirm').click();
    await expect(dialog).toHaveCount(0);
    expect(accepted).toEqual([]);
    // Resolved while the page stays open: the press asks the wallet afresh.
    state[hold] = 0;
    await accept.click();
    await expect(dialog).toContainText('Buy "Stub Hat" for $4.00?');
  });
}

test('the reminder goes when the wallet page is left with enough money', async ({ page }) => {
  const state = { balance: 5 };
  const { l } = await setup(page, state);
  await page.route(/\/api\/listings\/check-active$/, (r) => r.fulfill(json([{ id: l.id, active: true, price: 15 }])));
  await page.goto('/wallet');
  await expect(note(page)).toContainText('$10.00 more is needed');
  state.balance = 20;
  await page.evaluate(() => window.dispatchEvent(new Event('sb:wallet-changed')));
  await expect(note(page)).toContainText('You now have enough for Stub Hat');
  await go(page, '/market');
  await expect(page.locator('h1').first()).toBeAttached();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('sb_buy_return'))).toBeNull();
  // Spent on something else since: it must not ask for money again.
  state.balance = 5;
  await page.evaluate(() => window.dispatchEvent(new Event('sb:wallet-changed')));
  await walletIsClean(page);
});

test('the reminder goes when the listing is off sale, and stays when nobody can say', async ({ page }) => {
  const { l } = await setup(page, { balance: 5 });
  let up = false;
  await page.route(/\/api\/listings\/check-active$/, (r) => r.fulfill(up ? json([{ id: l.id, active: false, price: null }]) : json({ code: 'DOWN' }, 500)));
  await page.goto('/wallet');
  await expect(note(page)).toContainText('$10.00 more is needed');
  await expect(page.locator('.wallet-amount-input-v2')).toHaveValue('10.00');
  up = true;
  await go(page, '/market');
  await walletIsClean(page);
});

test('the reminder for the cart goes when the cart is empty', async ({ page }) => {
  await setup(page, { balance: 5 }, { href: '/cart', label: 'your cart', listingId: undefined });
  await page.addInitScript(() => { localStorage.setItem('sb_cart', '[]'); localStorage.setItem('sb_cart_synced:1', '1'); });
  await page.route(/\/api\/cart$/, (r) => r.fulfill(json([])));
  await page.goto('/wallet');
  await expect(page.locator('.wallet-hero-balance')).toBeVisible();
  await expect(note(page)).toHaveCount(0);
  await expect(page.locator('.wallet-amount-input-v2')).toHaveValue('');
});

test('purchases paused by a protection claim are said before the press', async ({ page }) => {
  const state = { balance: 0, claimHoldCount: 1 };
  const { l } = await setup(page, state, null);
  const bought = [];
  await page.route(/\/api\/(listings\/\d+\/buy|cart\/checkout)$/, (r) => { bought.push(1); return r.fulfill(json({ code: 'STUB', message: 'stub' }, 400)); });
  await page.goto(`/item/${l.item.id}`);
  await expect(page.getByTestId('purchases-paused')).toContainText('Purchases and bids are paused while a protection claim of yours is waiting for support');
  await page.locator('.item-rail-actions-buy').first().click();
  const dialog = page.getByRole('dialog', { name: 'Confirm purchase' });
  await expect(dialog.getByTestId('buy-confirm-paused')).toContainText('are paused while a protection claim');
  // No use in adding money or a trade URL first.
  await expect(dialog.getByRole('button', { name: /^Add|^Confirm|^Save/ })).toHaveCount(0);
  await dialog.locator('.cart-confirm-actions').getByRole('button', { name: 'Close' }).click();

  await page.evaluate((c) => { localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:1', '1'); },
    [{ id: l.id, itemId: l.item.id, name: l.item.name, price: l.price, thumb: null, sellerUserId: null }]);
  await page.route(/\/api\/cart$/, (r) => (r.request().method() === 'GET' ? r.fulfill(json([l.id])) : r.fulfill(json({}))));
  await page.goto('/cart');
  await page.locator('.cart-pay').click();
  await expect(page.getByTestId('cart-paused')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Confirm ·/ })).toBeDisabled();
  expect(bought).toEqual([]);

  // Resolved: the page is as before.
  state.claimHoldCount = 0;
  await page.goto(`/item/${l.item.id}`);
  await expect(page.locator('.item-rail-actions-buy').first()).toBeVisible();
  await expect(page.getByTestId('purchases-paused')).toHaveCount(0);
});

test('an auction ending on the open page updates the sold count and the last sale', async ({ page }) => {
  const item = { id: 5, name: 'End Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 0, isListed: true, supply: 8, totalSold: 7 };
  const row = { id: 71, status: 'ACTIVE', listingType: 'AUCTION', price: 5, currentBid: 20, bidCount: 1, sellerUserId: 9, sellerName: 'sam',
    listedAt: Date.now() - 9000, expiresAt: Date.now() + 3600_000, item };
  let sold = false;
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor(u) { this.on = {}; if (/bids\/stream/.test(u)) window.stream = this; }
      addEventListener(k, f) { (this.on[k] = this.on[k] || []).push(f); }
      fire(k, data) { (this.on[k] || []).forEach(f => f({ data })); }
      close() {}
    };
  });
  await page.route('**/api/**', r => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', r => r.fulfill(json({ signedIn: false })));
  const now = () => ({ ...item, totalSold: sold ? 8 : 7 });
  await page.route('**/api/items/5', r => r.fulfill(json(now())));
  await page.route('**/api/items/batch?*', r => r.fulfill(json([now()])));
  await page.route('**/api/items/5/velocity', r => r.fulfill(json({ soldLast24h: sold ? 1 : 0, soldLast7d: 1, soldLast30d: 1, volumeLast30d: 12, lastSoldPrice: sold ? 20 : 12, lastSoldAt: Date.now() - 60_000 })));
  const day = (n, price) => ({ id: n, price, volume: 1, dayLabel: `d${n}`, recordedAt: Date.now() - n * 86400_000 });
  await page.route('**/api/items/5/history', r => r.fulfill(json([day(3, 10), day(2, 12), ...(sold ? [day(0, 20)] : [])])));
  await page.route('**/api/items/5/recent-sales*', r => r.fulfill(json(sold ? [{ listingId: 71, price: 20, soldAt: Date.now() - 1000 }] : [])));
  await page.route('**/api/listings/item/5*', r => r.fulfill(json(sold ? [] : [row])));
  await page.route(/\/api\/listings\/71(\?|$)/, r => r.fulfill(json(sold ? { ...row, status: 'SOLD', expiresAt: Date.now() - 1000 } : row)));
  await page.route('**/api/bids/listing/71', r => r.fulfill(json([{ id: 1, listingId: 71, bidderUserId: null, bidderName: 'Bidder #1', amount: 20, status: sold ? 'WON' : 'WINNING', kind: 'MANUAL', createdAt: Date.now() - 60_000 }])));
  await page.goto('/item/5?listing=71');
  const body = page.locator('.modal-body');
  await expect(body).toContainText('7 sold');
  await expect(body).toContainText('Last sold · $12.00');
  const chart = page.locator('.item-section', { has: page.getByRole('heading', { name: 'Price history' }) });
  await expect(chart).toContainText('30-day range · $10.00 – $12.00');
  sold = true;
  await page.evaluate(d => window.stream.fire('bid', JSON.stringify(d)),
    { listingId: 71, currentBid: '20.00', bidCount: 1, expiresAt: Date.now() - 100, status: 'SOLD' });
  // Well inside the page's own 30-second read.
  await expect(body).toContainText('8 sold', { timeout: 6000 });
  await expect(body).toContainText('Last sold · $20.00');
  await expect(body).toContainText('Recent sales on SkinBox (1)');
  // The chart takes the sale in as well.
  await expect(chart).toContainText('30-day range · $10.00 – $20.00');
});
