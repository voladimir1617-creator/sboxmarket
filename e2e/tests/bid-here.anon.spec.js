// @ts-check
const { test, expect } = require('@playwright/test');

// A first bid is finished where it was started, a counter says who ended it,
// and a confirmed trade leads to its review (2026-12-28). Every answer is
// stubbed: nothing is bid or bought on the server.
const json = (body, status = 200, headers = {}) => ({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
const ME = 3, NOW = Date.now(), DAY = 864e5;
const GOOD = 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCdEf12';
const item = { id: 5, name: 'Bid Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 10, isListed: true, supply: 1 };

async function signedIn(page, me = {}) {
  const user = { id: ME, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, steamId64: '1', tradeUrl: GOOD, ...me };
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(user)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 100, currency: 'USD' })));
  return user;
}

async function auction(page, extra = {}, other = []) {
  const user = await signedIn(page, { tradeUrl: '' });
  const l = { id: 70, status: 'ACTIVE', listingType: 'AUCTION', price: 10, currentBid: null, bidCount: 0, sellerUserId: 8, sellerName: 'eve', listedAt: NOW, expiresAt: NOW + DAY, item, ...extra };
  /** @type {any[]} */
  const calls = [];
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([l, ...other])));
  await page.route('**/api/listings/70', (r) => r.fulfill(json(l)));
  await page.route('**/api/bids/listing/70*', (r) => r.fulfill(json([])));
  await page.route('**/api/bids/stream/**', (r) => r.abort());
  await page.route('**/api/profile/trade-url', (r) => {
    const { tradeUrl } = r.request().postDataJSON();
    calls.push(['url', tradeUrl]);
    if (tradeUrl !== GOOD) return r.fulfill(json({ code: 'INVALID', message: 'That trade URL belongs to a different Steam account.' }, 400));
    user.tradeUrl = tradeUrl;
    return r.fulfill(json({ tradeUrl }));
  });
  await page.route(/\/api\/bids$/, (r) => { calls.push(['bid', r.request().postDataJSON().amount]); return r.fulfill(json({ id: 1, status: 'WINNING', amount: 12 })); });
  await page.goto('/item/5');
  return calls;
}

for (const width of [390, 1440]) {
  test(`a first bid takes the trade URL in place and keeps the bid (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const calls = await auction(page);
    const form = page.locator('.auction-bid-form');
    const bid = form.getByRole('textbox', { name: 'Bid amount in US dollars' });
    await bid.fill('12', { timeout: 20_000 });
    const send = form.getByRole('button', { name: 'Save trade URL & bid' });
    await send.click();
    const url = form.getByLabel('Where should the item be sent?');
    await expect(form.getByRole('alert')).toHaveText('Paste your Steam trade URL first.');
    await expect(url).toBeFocused();
    expect(calls).toEqual([]);
    await url.fill('https://steamcommunity.com/tradeoffer/new/?partner=2&token=x');
    await send.click();
    await expect(form.getByRole('alert')).toContainText('belongs to a different Steam account');
    await expect(bid).toHaveValue('12');
    await url.fill(GOOD);
    await send.click();
    await expect(page.locator('.sale-toast').filter({ hasText: 'Bid $12.00' })).toBeVisible();
    expect(calls.slice(1)).toEqual([['url', GOOD], ['bid', 12]]);
    await expect(url).toHaveCount(0);
    await expect(form.getByRole('button', { name: 'Place Bid' })).toBeVisible();
  });
}

test('with only Buy Now left the auction still asks for the trade URL', async ({ page }) => {
  await auction(page, { currentBid: 19.9, bidCount: 1, buyNowPrice: 20 });
  await page.locator('.auction-panel').getByRole('button', { name: 'Buy Now' }).click({ timeout: 20_000 });
  await expect(page.getByLabel('Where should the item be sent?')).toBeFocused();
  await expect(page.locator('dialog.ask')).toHaveCount(0);
});

test('the item page says when the trade URL is asked for, and its Buy button asks', async ({ page }) => {
  await auction(page, {}, [{ id: 71, status: 'ACTIVE', listingType: 'BUY_NOW', price: 11, sellerUserId: 9, sellerName: 'dan', listedAt: NOW, item }]);
  await expect(page.getByText('You can paste it when you buy, bid or make an offer.')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('link', { name: 'Add it now' })).toHaveAttribute('href', '/profile?set=trade-url');
  await page.locator('.listing-actions').getByRole('button', { name: 'Buy', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Confirm purchase' }).getByLabel('Where should the item be sent?')).toBeVisible();
});

test('each open setup step leads to its field', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const user = await signedIn(page, { tradeUrl: '' });
  await page.route('**/api/profile/me', (r) => r.fulfill(json({ user, stats: {}, twoFactorEnabled: false })));
  await page.goto('/profile');
  const steps = page.locator('.profile-setup-steps');
  await steps.getByRole('link', { name: 'Set your Steam trade URL' }).click({ timeout: 20_000 });
  await expect(page).toHaveURL(/\/profile\/personal$/);
  await expect(page.locator('#profile-trade-url-input')).toBeFocused();
  await expect(page.locator('#profile-trade-url-input')).toBeInViewport({ ratio: 1 });
  await page.goBack();
  await steps.getByRole('link', { name: 'Verify your email' }).click();
  await expect(page.locator('#profile-email-input')).toBeFocused();
  await expect(page.locator('#profile-email-input')).toBeInViewport({ ratio: 1 });
  await page.goBack();
  await steps.getByRole('link', { name: 'Protect your account with 2FA (recommended)' }).click();
  await expect(page.getByRole('button', { name: 'Enable 2FA', exact: true })).toBeFocused();
});

// ── Counters ──────────────────────────────────────────────────
const offer = (id, extra) => ({ id, listingId: 60 + id, itemId: 5, itemName: 'Hat ' + id, buyerUserId: ME, sellerUserId: 8, buyerName: 'carol', sellerName: 'eve',
  amount: 7, askingPrice: 10, author: 'SELLER', createdAt: NOW - id * 1000, updatedAt: NOW, ...extra });
const counters = [offer(1, { status: 'DECLINED' }), offer(2, { status: 'REJECTED' }), offer(3, { status: 'CANCELLED' }), offer(4, { status: 'CANCELLED', author: 'USER' })];
for (const [side, words] of [['outgoing', ['You declined', 'Seller withdrew', 'Closed', 'Cancelled']], ['incoming', ['Buyer declined', 'You withdrew', 'Closed', 'Cancelled']]]) {
  for (const path of [`/offers/${side}`, `/profile/offers?view=${side}`]) {
    test(`a counter that ended says who ended it (${path})`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await signedIn(page);
      await page.route('**/api/offers/outgoing', (r) => r.fulfill(json(side === 'outgoing' ? counters : [])));
      await page.route('**/api/offers/incoming', (r) => r.fulfill(json(side === 'incoming' ? counters : [])));
      await page.goto(path);
      await expect(page.locator('.offer-row .wallet-tx-status')).toHaveText(/** @type {string[]} */ (words), { timeout: 20_000 });
      if (!path.startsWith('/offers')) return;
      const chips = page.getByRole('group', { name: 'Offer status' });
      await expect(chips.getByRole('button')).toHaveText(['All · 4', 'Declined · 1', 'Cancelled · 2', 'Closed · 1']);
      await chips.getByRole('button', { name: 'Declined · 1' }).click();
      await expect(page.locator('.offer-row')).toHaveCount(1);
    });
  }
}

for (const [who, id, word] of /** @type {[string, number, string][]} */ ([['buyer', ME, 'You declined'], ['seller', 8, 'Buyer declined'], ['visitor', 77, 'Buyer declined']])) {
  test(`the item page thread tells the ${who} who ended the counter`, async ({ page }) => {
    await signedIn(page, { id });
    await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
    await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([{ id: 61, status: 'ACTIVE', listingType: 'BUY_NOW', price: 10, sellerUserId: 8, sellerName: 'eve', listedAt: NOW, item }])));
    await page.route('**/api/offers/thread/61', (r) => r.fulfill(json([offer(1, { status: 'DECLINED', buyerUserId: who === 'visitor' ? null : ME })])));
    await page.goto('/item/5');
    await expect(page.locator('.item-offer-status')).toHaveText(word, { timeout: 20_000 });
  });
}

// ── The review after Confirm receipt ──────────────────────────
test('after Confirm receipt the review of that trade is one press away', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  const row = (id, state) => ({ id, listingId: 1, itemId: 5, itemName: 'Hat ' + id, buyerUserId: ME, sellerUserId: 8, price: 5, feeAmount: 0.1, state,
    createdAt: NOW, updatedAt: NOW, unreadCount: 0, counterpartyName: 'eve' });
  let state = 'PENDING_BUYER_CONFIRM';
  await page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill(json([row(91, state), row(90, 'VERIFIED')], 200, { 'X-Total-Count': '2' })));
  await page.route('**/api/trades/91/confirm', (r) => { state = 'VERIFIED'; return r.fulfill(json({ id: 91, state })); });
  await page.route('**/api/reviews', (r) => r.fulfill(json({ id: 1, rating: 5 })));
  await page.goto('/profile/trades?state=WAITING');
  await page.getByRole('button', { name: /^Confirm receipt for/ }).click({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Release funds' }).click();
  const next = page.getByTestId('review-next');
  await expect(next).toContainText('"Hat 91" is yours. How was trading with eve?');
  await expect(page.locator('#trade-91')).toHaveCount(0);
  const go = next.getByRole('button', { name: 'Leave a review' });
  await expect(go).toBeFocused();
  await expect(go).toBeInViewport({ ratio: 1 });
  await go.click();
  const dlg = page.getByRole('dialog', { name: 'Leave a review' });
  await expect(dlg).toContainText('Hat 91');
  await dlg.getByRole('radio', { name: '5 stars' }).click();
  await dlg.getByRole('button', { name: 'Submit review' }).click();
  await expect(next).toHaveCount(0);
});
