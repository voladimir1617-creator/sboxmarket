// @ts-check
const { test, expect } = require('@playwright/test');

// What a buyer has to know is on the screen he is looking at (2026-12-28):
// a cart row that was sold, a refused trade URL, a rival's higher bid, a won
// auction, a wrong raise. Every answer is stubbed: nothing is bought or bid.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = 3, NOW = Date.now(), DAY = 864e5;
const GOOD = 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCdEf12';
const item = { id: 5, name: 'Told Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 10, isListed: true, supply: 1 };
const PHONE = { width: 390, height: 844 };

async function signedIn(page, me = {}) {
  await page.addInitScript(() => {
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
    // @ts-ignore a stream the test speaks through
    window.EventSource = class {
      constructor(u) { this.on = {}; if (/bids\/stream/.test(u)) window.stream = this; }
      addEventListener(k, f) { (this.on[k] = this.on[k] || []).push(f); }
      fire(k, data) { (this.on[k] || []).forEach(f => f({ data })); }
      close() {}
    };
  });
  const user = { id: ME, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, steamId64: '1', tradeUrl: GOOD, ...me };
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(user)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 100, currency: 'USD' })));
}
/** Wholly on screen and under nothing that is fixed over the page. */
const uncovered = (loc) => loc.evaluate((el) => {
  const b = el.getBoundingClientRect();
  return [b.top + 2, b.bottom - 2].every((y) => y > 0 && y < innerHeight && el.contains(document.elementFromPoint(b.left + b.width / 2, y)));
});

// ── Cart ──────────────────────────────────────────────────────
async function cart(page, me, checkout) {
  await signedIn(page, me);
  const rows = [1, 2, 3, 4, 5].map((n) => ({ id: 900 + n, itemId: 5, name: 'Told Hat ' + n, price: '2.00', thumb: null, sellerUserId: 8, sellerName: 'eve' }));
  await page.addInitScript((c) => { localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:3', '1'); }, rows);
  await page.route(/\/api\/cart$/, (r) => r.fulfill(json(r.request().method() === 'GET' ? rows.map((x) => x.id) : {})));
  const gone = new Set();
  await page.route(/\/api\/listings\/check-active$/, (r) => r.fulfill(json(rows.map((x) => ({ id: x.id, active: !gone.has(x.id), price: 2 })))));
  await page.route(/\/api\/profile\/trade-url$/, (r) => r.fulfill(json({ code: 'INVALID', message: 'That trade URL belongs to a different Steam account.' }, 400)));
  await page.route(/\/api\/cart\/checkout$/, (r) => {
    const body = checkout(rows);
    body.results.forEach((x) => x.status === 'FAILED' && gone.add(x.listingId));
    return r.fulfill(json(body));
  });
  await page.goto('/cart');
  await page.locator('.cart-pay').click({ timeout: 20_000 });
  return page.getByRole('dialog', { name: 'Confirm purchase' });
}
const soldRow = (n) => (rows) => ({ successful: rows.length - n, failed: n,
  results: rows.map((x, i) => (i < n ? { listingId: x.id, status: 'FAILED', code: 'LISTING_NOT_AVAILABLE', error: 'gone' } : { listingId: x.id, status: 'OK' })) });

for (const [width, sold] of [[390, 1], [360, 5], [1440, 1]]) {
  test(`after a checkout that leaves rows the cart notice is on screen (${width}, ${sold} sold)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const dialog = await cart(page, {}, soldRow(sold));
    await dialog.getByRole('button', { name: /^Confirm · / }).click();
    await expect(page.locator('.sale-toast')).toContainText('was not bought');
    const notice = page.locator('.item-note').filter({ hasText: 'no longer available' });
    await expect(notice).toBeVisible();
    await expect.poll(() => uncovered(notice)).toBe(true);
    await expect.poll(() => uncovered(page.getByRole('button', { name: 'Remove unavailable' }))).toBe(true);
    await page.waitForTimeout(600);
    expect(await uncovered(notice)).toBe(true);
  });
}

for (const size of [PHONE, { width: 360, height: 640 }]) {
  test(`a trade URL refused at checkout says why above the buttons (${size.width}x${size.height})`, async ({ page }) => {
    await page.setViewportSize(size);
    const dialog = await cart(page, { tradeUrl: '' }, soldRow(0));
    await dialog.getByLabel('Where should your items be sent?').fill('https://steamcommunity.com/tradeoffer/new/?partner=2&token=x');
    // The dialog as a thumb leaves it: the field just above the buttons, so
    // the reason comes out below the fold. (A Playwright click would scroll.)
    await dialog.evaluate((el) => {
      const field = el.querySelector('#cart-tradeurl-input'), bar = el.querySelector('.cart-confirm-actions');
      if (field && bar) el.scrollTop += field.getBoundingClientRect().bottom + 12 - bar.getBoundingClientRect().top;
    });
    await dialog.getByRole('button', { name: /^Save trade URL & buy/ }).evaluate((/** @type {HTMLElement} */ el) => el.click());
    const why = dialog.getByRole('alert');
    await expect(why).toContainText('belongs to a different Steam account');
    await expect.poll(() => uncovered(why)).toBe(true);
  });
}

// ── Auction ───────────────────────────────────────────────────
const bid = (id, mine, amount, status) => ({ id, listingId: 70, bidderUserId: mine ? ME : null, bidderName: mine ? 'carol' : 'Bidder #1', amount, status, kind: 'MANUAL', createdAt: NOW - 60_000 + id });
const other = { id: 71, status: 'ACTIVE', listingType: 'BUY_NOW', price: 9, sellerUserId: 8, sellerName: 'eve', listedAt: NOW, item };

async function auction(page, row, bids, others = []) {
  await signedIn(page);
  const s = { bids, placed: [], row: { id: 70, status: 'ACTIVE', listingType: 'AUCTION', price: 5, currentBid: 6, bidCount: 1, sellerUserId: 9, sellerName: 'sam',
    listedAt: NOW - 9000, expiresAt: NOW + DAY, item, ...row } };
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([...(s.row.status === 'ACTIVE' ? [s.row] : []), ...others])));
  await page.route(/\/api\/listings\/70(\?|$)/, (r) => r.fulfill(json(s.row)));
  await page.route('**/api/bids/listing/70*', (r) => r.fulfill(json(s.bids)));
  await page.route(/\/api\/bids$/, (r) => { s.placed.push(r.request().postDataJSON()); return r.fulfill(json({ id: 9, status: 'WINNING', amount: r.request().postDataJSON().amount })); });
  await page.goto('/item/5?listing=70');
  await expect(page.locator('.auction-panel')).toContainText(/Time left|Status/, { timeout: 20_000 });
  return s;
}
/** The server's word that the bidding moved, with the bids as they now are. */
async function moved(page, s, amount, bids) {
  s.bids = bids;
  s.row = { ...s.row, currentBid: amount, bidCount: bids.length };
  await page.evaluate((d) => window['stream'].fire('bid', JSON.stringify(d)), { listingId: 70, currentBid: amount, bidCount: bids.length, expiresAt: s.row.expiresAt, status: 'ACTIVE' });
}
const outbidToast = (page) => page.locator('.sale-toast').filter({ hasText: 'outbid' });

test('a top bidder at the bid field is told once that he was outbid, and at what', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const s = await auction(page, {}, [bid(1, true, 6, 'WINNING')]);
  await expect(page.locator('.auction-panel')).toContainText("You're the top bidder");
  await page.locator('.auction-bid-form .btn-accent').evaluate((el) => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
  await page.locator('.auction-history').evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
  await moved(page, s, 6.5, [bid(2, false, 6.5, 'WINNING'), bid(1, true, 6, 'OUTBID')]);
  await expect(outbidToast(page)).toHaveText(/You were outbid.*now \$6\.50/);
  await expect(outbidToast(page)).toBeInViewport({ ratio: 1 });
  // The rival raising himself is no second loss.
  await moved(page, s, 7, [bid(3, false, 7, 'WINNING'), bid(2, false, 6.5, 'OUTBID'), bid(1, true, 6, 'OUTBID')]);
  await expect(page.locator('.auction-bid')).toHaveText('$7.00');
  await page.waitForTimeout(300);
  await expect(outbidToast(page)).toHaveCount(1);
});

test('with the panel in view its own line says it, without a second message', async ({ page }) => {
  const s = await auction(page, {}, [bid(1, true, 6, 'WINNING')]);
  const line = page.locator('.auction-status-banner.losing');
  await page.locator('.auction-panel').evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await moved(page, s, 6.5, [bid(2, false, 6.5, 'WINNING'), bid(1, true, 6, 'OUTBID')]);
  await expect(line).toContainText('You were outbid');
  await expect(line).toContainText('$6.50');
  await expect(line).toBeInViewport({ ratio: 1 });
  await page.waitForTimeout(300);
  await expect(outbidToast(page)).toHaveCount(0);
});

test('one who opens the page already outbid, or whose auction ends, gets no such message', async ({ page }) => {
  await page.setViewportSize(PHONE);
  const s = await auction(page, { currentBid: 6.5, bidCount: 2 }, [bid(2, false, 6.5, 'WINNING'), bid(1, true, 6, 'OUTBID')]);
  await page.waitForTimeout(500);
  await expect(outbidToast(page)).toHaveCount(0);
  await moved(page, s, 7, [bid(3, true, 7, 'WINNING'), bid(2, false, 6.5, 'OUTBID')]);
  await expect(page.locator('.auction-panel')).toContainText("You're the top bidder");
  s.row = { ...s.row, status: 'SOLD', expiresAt: Date.now() - 100 };
  s.bids = [bid(3, true, 7, 'LOST'), bid(2, false, 6.5, 'WON')];
  await page.evaluate((d) => window['stream'].fire('bid', JSON.stringify(d)), { listingId: 70, currentBid: 6.5, bidCount: 2, expiresAt: s.row.expiresAt, status: 'SOLD' });
  await expect(page.locator('.auction-panel')).toContainText('the next bidder won');
  await expect(outbidToast(page)).toHaveCount(0);
});

test('Enter in the bid field does what the button does', async ({ page }) => {
  const s = await auction(page, {}, [bid(1, false, 6, 'WINNING')], [other]);
  const field = page.getByRole('textbox', { name: 'Bid amount in US dollars' });
  await field.fill('3');
  await field.press('Enter');
  await expect(page.locator('#bid-err')).toContainText('Minimum bid is $6.10');
  // Above the Buy Now copy: the same question first, and nothing sent yet.
  await field.fill('12');
  await field.press('Enter');
  const ask = page.getByRole('alertdialog', { name: 'Bid more than the Buy Now price?' });
  await expect(ask).toBeVisible();
  expect(s.placed).toEqual([]);
  await ask.getByRole('button', { name: 'Go back' }).click();
  await field.fill('7');
  await field.press('Enter');
  await expect(page.locator('.sale-toast').filter({ hasText: 'Bid $7.00' })).toBeVisible();
  expect(s.placed.map((b) => b.amount)).toEqual([7]);
});

for (const [who, sellerUserId, href] of /** @type {[string, number|null, string][]} */ ([['a seller', 9, '/profile/trades'], ['SkinBox', null, '/sell?source=internal']])) {
  test(`the winner of an auction by ${who} reads that first, with the way to the item`, async ({ page }) => {
    await page.setViewportSize(PHONE);
    await auction(page, { status: 'SOLD', expiresAt: NOW - DAY, currentBid: 7, bidCount: 2, sellerUserId }, [bid(2, true, 7, 'WON'), bid(1, false, 6, 'LOST')], [other]);
    const note = page.getByTestId('ended-link-note');
    await expect(note).toContainText('You won this auction');
    await expect(note).toContainText('$7.00');
    await expect(note.getByRole('link')).toHaveAttribute('href', href);
    await page.evaluate(() => scrollTo(0, 0));
    await expect.poll(() => uncovered(note)).toBe(true);
    // The won auction is in front, so the other copy's price is in the line under it.
    const price = await page.getByTestId('cheaper-copy-note').boundingBox(), box = await note.boundingBox();
    expect(box && price && box.y < price.y).toBe(true);
    await expect(page.locator('.auction-panel').getByRole('link')).toHaveAttribute('href', href);
  });
}

test('a loser still reads that the auction ended', async ({ page }) => {
  await auction(page, { status: 'SOLD', expiresAt: NOW - DAY, currentBid: 7, bidCount: 2 }, [bid(2, false, 7, 'WON'), bid(1, true, 6, 'LOST')], [other]);
  await expect(page.getByTestId('ended-link-note')).toContainText('The auction you opened has ended at $7.00.');
  await expect(page.getByTestId('ended-link-note')).not.toContainText('won');
});

// ── Offers ────────────────────────────────────────────────────
for (const path of ['/offers/outgoing', '/profile/offers?view=outgoing']) {
  test(`a refused raise says why at the field, once (${path})`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await signedIn(page);
    const offer = { id: 1, listingId: 61, itemId: 5, itemName: 'Told Hat', buyerUserId: ME, sellerUserId: 8, buyerName: 'carol', sellerName: 'eve', amount: 7, askingPrice: 10, author: 'USER', status: 'PENDING', createdAt: NOW, updatedAt: NOW };
    await page.route('**/api/offers/outgoing', (r) => r.fulfill(json([offer])));
    await page.route('**/api/offers/incoming', (r) => r.fulfill(json([])));
    await page.route('**/api/offers/1/raise', (r) => r.fulfill(json({ code: 'RAISE_AT_OR_ABOVE_ASK', message: 'At or above the ask, buy instead of offer (ask $9.00)' }, 400)));
    await page.goto(path);
    await page.locator('.offer-row').getByRole('button', { name: 'Raise' }).click({ timeout: 20_000 });
    const field = page.getByRole('textbox', { name: /^Raise offer to/ });
    for (let i = 0; i < 3; i++) {
      await field.fill('9.50');
      await field.press('Enter');
      await expect(page.getByText('At or above the ask')).toHaveCount(1);
      await page.waitForTimeout(150);
    }
    await expect(page.getByText('At or above the ask')).toHaveCount(1);
    await expect(page.locator('.sale-toast')).toHaveCount(0);
    await expect(field).toHaveAttribute('aria-describedby', 'offer-amount-err');
    expect(await uncovered(field)).toBe(true);
    await field.fill('8');
    await expect(page.getByText('At or above the ask')).toHaveCount(0);
  });
}
