// @ts-check
// An item page before it is known who is signed in, and when that can't be read:
// a signed-in buyer was told "Sign in to buy" and sent to Steam. Also the
// deposit asked for when winning bids take more than the balance.
// Every answer is given here, so nothing on the test server changes.
const { test, expect } = require('@playwright/test');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const item = { id: 5, name: 'Red Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 20, isListed: true, supply: 1, totalSold: 5 };
const copy = { id: 70, status: 'ACTIVE', listingType: 'BUY_NOW', price: 20, sellerUserId: 8, sellerName: 'eve', listedAt: Date.now(), item };
const auction = { ...copy, id: 71, listingType: 'AUCTION', price: 10, currentBid: 12, bidCount: 1, buyNowPrice: 90, expiresAt: Date.now() + 3600_000 };

/** @param {{listing?: any, wallet?: any, bids?: any[]}} [o] */
async function itemPage(page, me, { listing = copy, wallet = { balance: 100 }, bids = [] } = {}) {
  const steam = [];
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', me);
  await page.route('**/api/auth/steam/login*', (r) => { steam.push(1); return r.fulfill({ status: 204 }); });
  await page.route('**/api/wallet', (r) => r.fulfill(json(wallet)));
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([listing])));
  await page.route('**/api/bids/listing/71*', (r) => r.fulfill(json(bids)));
  await page.goto('/item/5');
  return steam;
}
const rail = (page) => page.locator('.item-rail-actions-buy');
const row = (page) => page.locator('.modal-listing-row .buy-btn');
const boxes = (page) => page.evaluate(() => ['.item-rail-actions-buy', '.item-rail-actions-bargain', '.modal-listing-row .buy-btn', '.modal-listing-row .listing-offer-btn']
  .map((s) => { const b = document.querySelector(s).getBoundingClientRect(); return [b.x, b.y, b.width, b.height].map(Math.round); }));

for (const who of ['guest', 'buyer']) {
  test(`while the sign-in check runs nothing is sent to Steam, then a ${who} gets their button`, async ({ page }) => {
    let answer = () => {};
    const known = new Promise((r) => { answer = () => r(null); });
    const steam = await itemPage(page, async (r) => { await known; await r.fulfill(json(who === 'guest' ? { signedIn: false } : ME)); });
    await expect(rail(page)).toHaveText('Checking sign-in…', { timeout: 20_000 });
    await expect(rail(page)).toHaveAttribute('aria-disabled', 'true');
    for (const b of [rail(page), row(page), page.locator('.item-rail-actions-bargain'), page.getByTestId('listing-offer-btn')]) {
      await b.click({ force: true });
    }
    expect(steam).toEqual([]);
    const before = await boxes(page);
    answer();
    if (who === 'buyer') { await expect(rail(page)).toHaveText('Buy now · $20.00'); return; }
    await expect(rail(page)).toHaveText('Sign in to buy · $20.00');
    await expect(row(page)).toHaveText('Sign in to buy');
    expect(await boxes(page), 'nothing moves for a guest').toEqual(before);
    await rail(page).click();
    await expect.poll(() => steam.length).toBe(1);
  });
}

test('a sign-in check that failed is asked again from the button, and focus stays on it', async ({ page }) => {
  let up = false;
  const steam = await itemPage(page, (r) => r.fulfill(up ? json(ME) : json({}, 503)));
  await expect(rail(page)).toHaveText("Couldn't check sign-in. Retry", { timeout: 20_000 });
  await expect(row(page).getByText('Retry')).toBeVisible();
  up = true;
  await rail(page).focus();
  await page.keyboard.press('Enter');
  await expect(rail(page)).toHaveText('Buy now · $20.00');
  await expect(rail(page)).toBeFocused();
  expect(steam).toEqual([]);
});

test('an auction waits for the sign-in check too', async ({ page }) => {
  let up = false;
  const steam = await itemPage(page, (r) => r.fulfill(up ? json({ signedIn: false }) : json({}, 503)), { listing: auction });
  const bid = page.locator('.auction-bid-form > .btn-accent');
  await expect(bid).toHaveText("Couldn't check sign-in. Retry", { timeout: 20_000 });
  up = true;
  await bid.click();
  await expect(bid).toHaveText('Sign in to bid');
  await expect(page.locator('.auction-status-banner .buy-btn')).toHaveText('Sign in to buy');
  expect(steam).toEqual([]);
});

test('with bids past the balance the missing sum is the one the server wants', async ({ page }) => {
  // 20 to pay, 10 there, 60 promised: 70, not 20.
  await itemPage(page, (r) => r.fulfill(json(ME)), { wallet: { balance: 10, bidsAmount: 10, bidsOverBalance: 50 } });
  await expect(page.locator('.item-note.is-bad')).toHaveText(
    /Balance \$10\.00 \(\$60\.00 held for auctions you're winning\), \$70\.00 short of this price\./, { timeout: 20_000 });
});

for (const [who, bids, words, deposit] of [
  ['other auctions', [{ id: 1, bidderUserId: 9, bidderName: 'x', amount: 12, status: 'WINNING', kind: 'MANUAL', createdAt: 1 }],
    "but $60.00 is held for other auctions you're winning", 'Deposit $20.00'],
  // The bid led here is replaced by the new one, not added to it.
  ['this auction', [{ id: 1, bidderUserId: 1, bidderName: 'Me', amount: 12, maxAmount: 60, status: 'WINNING', kind: 'AUTO', createdAt: 1 }], null, null],
]) {
  test(`a bid counts money held for ${who} as the server does`, async ({ page }) => {
    await itemPage(page, (r) => r.fulfill(json(ME)), { listing: auction, bids, wallet: { balance: 70, bidsAmount: 60, bidsOverBalance: 0 } });
    await expect(page.locator('.auction-history')).toBeVisible({ timeout: 20_000 });
    await page.getByLabel('Bid amount in US dollars').fill('30');
    const note = page.locator('.auction-bid-form .item-note.is-bad');
    if (!words) { await expect(note).toHaveCount(0); return; }
    await expect(note).toContainText(words);
    await expect(note.getByRole('link')).toHaveText(deposit || '');
  });
}

test('Retry on the wallet history says it is loading', async ({ page }) => {
  await itemPage(page, (r) => r.fulfill(json(ME)));
  let calls = 0;
  await page.route(/\/api\/wallet\/transactions/, async (r) => {
    if (calls++ > 0) await new Promise((ok) => setTimeout(ok, 1500));
    await r.fulfill(json({ error: 'x' }, 500));
  });
  await page.goto('/wallet/history');
  const alert = page.getByRole('alert').filter({ hasText: "Couldn't load your transactions" });
  await alert.getByRole('button').click({ timeout: 20_000 });
  await expect(alert.getByRole('button')).toHaveText('Loading…');
});
