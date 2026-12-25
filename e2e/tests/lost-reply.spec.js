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

test('pressing again after a long drop does not place a second buy order', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/market');
  const order = { itemId: 33, maxPrice: 0.02, quantity: 1 };
  let down = true;
  await page.route('**/api/buy-orders', async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    if (!down) return r.continue();
    if (!r.request().headers()['x-request-check']) await r.fetch();
    await r.abort('failed');
  });
  const first = await call(page, 'createBuyOrder', order);
  expect(first.code).toBe('NETWORK_ERROR');
  expect(first.error).toContain('Check your balance');
  down = false;
  const again = await call(page, 'createBuyOrder', order);
  expect(again.id).toBeTruthy();
  const mine = await (await page.request.get(`${JAR}/api/buy-orders`)).json();
  expect(mine.filter(o => Number(o.maxPrice) === 0.02 && o.status === 'ACTIVE').length).toBe(1);
  await call(page, 'deleteBuyOrder', again.id);
});
