// @ts-check
const { test, expect } = require('@playwright/test');

// A money request reaches the server but its reply never reaches the page (a
// phone losing signal). The page must find out what happened, not guess.
const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
const balance = async (page) => Number((await (await page.request.get(`${JAR}/api/wallet`)).json()).balance);

/** The cheapest listing the signed-in user can buy. */
async function cheapest(page) {
  const me = await (await page.request.get(`${JAR}/api/auth/steam/me`)).json();
  const rows = await (await page.request.get(`${JAR}/api/listings?sort=price_asc`)).json();
  return rows.find(r => r.listingType === 'BUY_NOW' && r.sellerUserId !== me.id);
}
const call = (page, fn, ...args) => page.evaluate(async ([f, a]) => (await import('/js/api.js'))[f](...a), [fn, args]);

test('a buy whose reply is lost is reported as bought, and charged once', async ({ page }) => {
  const l = await cheapest(page);
  const before = await balance(page);
  let sent = 0;
  await page.route(`**/api/listings/${l.id}/buy`, async (r) => {
    sent++;
    if (sent > 1) return r.continue();
    await r.fetch();          // the server does the work…
    await r.abort('failed');  // …and the answer is lost
  });
  await page.goto('/market');
  const res = await call(page, 'buyListing', l.id, l.price);
  expect(res.error).toBeUndefined();
  expect(sent).toBe(2);
  expect(before - await balance(page)).toBeCloseTo(Number(l.price), 2);
});

test('a buy that never reached the server says so, and buys nothing', async ({ page }) => {
  const l = await cheapest(page);
  const before = await balance(page);
  let sent = 0;
  await page.route(`**/api/listings/${l.id}/buy`, (r) => (++sent > 1 ? r.continue() : r.abort('failed')));
  await page.goto('/market');
  const res = await call(page, 'buyListing', l.id, l.price);
  // Just after a start the server can't vouch for what came before it.
  expect(['REQUEST_NOT_RECEIVED', 'REQUEST_UNKNOWN']).toContain(res.code);
  expect(await balance(page)).toBeCloseTo(before, 2);
});

/** The server does the first request, its reply is lost, and nothing gets through until `up()`. */
async function loseReply(page, path) {
  const net = { down: true, posts: 0, checks: 0 };
  await page.route(path, async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    const check = !!r.request().headers()['x-request-check'];
    if (!net.down) { check ? net.checks++ : net.posts++; return r.continue(); }
    if (!check) { net.posts++; await r.fetch(); }
    await r.abort('internetdisconnected');
  });
  net.up = () => { net.down = false; };
  return net;
}
const activeOrders = async (page, max) => (await (await page.request.get(`${JAR}/api/buy-orders`)).json())
  .filter(o => Number(o.maxPrice) === max && o.status === 'ACTIVE');

test('replies that are not about the request do not count as its answer', async ({ page }) => {
  const l = await cheapest(page);
  const before = await balance(page);
  const seen = [];
  await page.route(`**/api/listings/${l.id}/buy`, async (r) => {
    seen.push(r.request().headers()['x-request-key']);
    if (seen.length === 1) { await r.fetch(); return r.fulfill({ status: 520, contentType: 'text/html', body: '<html>520</html>' }); }
    if (seen.length === 2) return r.fulfill({ status: 503, contentType: 'application/json', body: '{"code":"DB_DOWN","message":"x"}' });
    if (seen.length === 3) return r.fulfill({ status: 401, contentType: 'application/json', body: '{"code":"UNAUTHORIZED","message":"x"}' });
    return r.continue();
  });
  await page.goto('/market');
  const res = await call(page, 'buyListing', l.id, l.price);
  expect(res.error).toBeUndefined();
  expect(seen.length).toBe(4);
  expect(new Set(seen).size).toBe(1);
  expect(before - await balance(page)).toBeCloseTo(Number(l.price), 2);
});

test('pressing again after a long drop does not place a second buy order', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/market');
  const order = { itemId: 33, maxPrice: 0.02, quantity: 1 };
  const net = await loseReply(page, '**/api/buy-orders');
  const first = await call(page, 'createBuyOrder', order);
  expect(first.code).toBe('NETWORK_ERROR');
  expect(first.error).toContain('check Buy Orders');
  net.up();
  const again = await call(page, 'createBuyOrder', order);
  expect(again.id).toBeTruthy();
  expect(net.posts).toBe(1);
  expect((await activeOrders(page, 0.02)).length).toBe(1);

  // Told once, the answer is used up: cancelled and placed again is a new order.
  await call(page, 'deleteBuyOrder', again.id);
  const fresh = await call(page, 'createBuyOrder', order);
  expect(fresh.id).not.toBe(again.id);
  expect((await activeOrders(page, 0.02)).map(o => o.id)).toEqual([fresh.id]);
  await call(page, 'deleteBuyOrder', fresh.id);
});

test('when signal returns the page says what happened, and placing it again is a new order', async ({ page, context }) => {
  test.setTimeout(60_000);
  await page.goto('/market');
  const order = { itemId: 33, maxPrice: 0.03, quantity: 1 };
  const net = await loseReply(page, '**/api/buy-orders');
  await context.setOffline(true);
  expect((await call(page, 'createBuyOrder', order)).code).toBe('NETWORK_ERROR');
  await expect(page.getByText("You're offline.")).toBeVisible();
  net.up();
  await context.setOffline(false);
  await expect(page.getByText("You're offline.")).toHaveCount(0, { timeout: 3000 });
  await expect(page.locator('.sale-toast').filter({ hasText: 'Your buy order went through' })).toBeVisible({ timeout: 6000 });
  await page.waitForTimeout(3100);   // a press this soon would still be answered with the first order
  const [placed] = await activeOrders(page, 0.03);
  await call(page, 'deleteBuyOrder', placed.id);
  const fresh = await call(page, 'createBuyOrder', order);
  expect(fresh.id).not.toBe(placed.id);
  await call(page, 'deleteBuyOrder', fresh.id);
});

test('a reload during the wait still tells the buyer it went through', async ({ page }) => {
  await page.goto('/market');
  const net = await loseReply(page, '**/api/buy-orders');
  page.evaluate(async () => (await import('/js/api.js')).createBuyOrder({ itemId: 33, maxPrice: 0.04, quantity: 1 })).catch(() => {});
  await expect.poll(() => net.posts).toBe(1);
  await expect.poll(async () => (await activeOrders(page, 0.04)).length).toBe(1);
  net.up();
  await page.reload();
  await expect(page.locator('.sale-toast').filter({ hasText: 'Your buy order went through' })).toBeVisible();
  expect(net.posts).toBe(1);
  for (const o of await activeOrders(page, 0.04)) await call(page, 'deleteBuyOrder', o.id);
});

test('a two-step code is never kept in the browser', async ({ page }) => {
  await page.goto('/market');
  await page.route('**/api/wallet/withdraw', r => r.abort('failed'));
  page.evaluate(async () => (await import('/js/api.js')).withdrawFunds(7, undefined, '123456')).catch(() => {});
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('sb_money_open'))).toContain('wallet/withdraw');
  expect(await page.evaluate(() => sessionStorage.getItem('sb_money_open'))).not.toContain('123456');
});

test('on the item page: lost signal, Close, and the next copy is not bought by pressing again', async ({ page, context }) => {
  test.setTimeout(75_000);
  const l = await cheapest(page);
  const before = await balance(page);
  const net = await loseReply(page, '**/api/listings/*/buy');
  await page.goto(`/item/${l.item.id}`);
  await page.getByRole('button', { name: /^Buy now/ }).first().click();
  await page.getByRole('button', { name: /^Confirm purchase/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByText("can't be stopped here")).toBeVisible();
  await expect(page.locator('.sale-toast').filter({ hasText: 'check Profile › Trades' })).toBeVisible({ timeout: 25_000 });
  // Another copy, pressed while the first is still open: the first is settled, this one isn't sent.
  const other = (await (await page.request.get(`${JAR}/api/listings?sort=price_asc`)).json())
    .find(r => r.listingType === 'BUY_NOW' && r.id !== l.id);
  net.up();
  const res = await call(page, 'buyListing', other.id, other.price);
  expect(res.code).toBe('EARLIER_REQUEST_DONE');
  expect(net.posts).toBe(1);
  const now = await balance(page);
  expect(before - now).toBeCloseTo(Number(l.price), 2);
  const shown = now.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  await expect(page.locator('nav.nav')).toContainText(shown);
});

test('a bid whose reply was lost is not raised by its own bidder', async ({ page }) => {
  test.setTimeout(60_000);
  const me = await (await page.request.get(`${JAR}/api/auth/steam/me`)).json();
  const rows = await (await page.request.get(`${JAR}/api/listings?sort=price_asc`)).json();
  const a = rows.find(r => r.listingType === 'AUCTION' && r.sellerUserId !== me.id && !r.buyNowPrice);
  test.skip(!a, 'no open auction in this data');
  const amount = Number(a.currentBid != null ? Number(a.currentBid) * 1.1 + 0.1 : a.price).toFixed(2);
  await page.goto('/market');
  const net = await loseReply(page, '**/api/bids');
  const first = await call(page, 'placeBid', a.id, Number(amount), null);
  expect(first.error).toContain('check Profile › Bids');
  net.up();
  const higher = await call(page, 'placeBid', a.id, Number(amount) + 1, null);
  expect(higher.code).toBe('EARLIER_REQUEST_DONE');
  expect(net.posts).toBe(1);
  expect(Number((await (await page.request.get(`${JAR}/api/listings/${a.id}`)).json()).currentBid)).toBeCloseTo(Number(amount), 2);
});
