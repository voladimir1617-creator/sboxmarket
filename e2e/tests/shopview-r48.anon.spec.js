// @ts-check
const { test, expect } = require('@playwright/test');

// Round 48: what a design review of the shop side found. Answers are stubbed.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = { id: 1, displayName: 'Owner', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdEFGH' };
const DAY = 86_400_000;
const HAT = { id: 5, name: 'Wizard Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 3, supply: 2, totalSold: 0, isListed: true };
const copy = (id, price, more = {}) => ({ id, price, listingType: 'BUY_NOW', status: 'ACTIVE', sellerName: 's', sellerUserId: 90, listedAt: Date.now(), item: HAT, ...more });
const LOT = copy(13, 4, { listingType: 'AUCTION', currentBid: 4, bidCount: 1, sellerUserId: 91, expiresAt: Date.now() + DAY });

async function stub(page, routes = {}, me = ME) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => { const p = new URL(r.request().url()).pathname; return r.fulfill(json(p in routes ? routes[p] : {})); });
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(me)));
}

test('the Reviews tabs show which one is open', async ({ page }) => {
  await stub(page);
  await page.goto('/profile/reviews');
  const tab = (name) => page.getByRole('tab', { name });
  const line = (name) => tab(name).evaluate((e) => getComputedStyle(e).borderBottomColor);
  await expect(tab(/^Received/)).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
  expect(await line(/^Received/)).not.toBe(await line(/^Given/));
  expect((await tab(/^Given/).boundingBox())?.height).toBeGreaterThanOrEqual(44);
});

test('no Buy now bar for another copy while a bid is filled in on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await stub(page, { '/api/items/5': HAT, '/api/listings/item/5': [copy(12, 3), LOT], '/api/listings': [copy(12, 3), LOT] });
  await page.goto('/item/5');
  const bar = page.locator('.item-buy-bar');
  const form = page.locator('.auction-bid-form');
  await expect(form).toBeAttached({ timeout: 20_000 });
  await form.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await expect(bar).toHaveCount(0);
  await page.locator('.site-footer').scrollIntoViewIfNeeded();
  await expect(bar).toContainText('Buy now');
});

test('the outage is said in one line of the site, with a way to the status page', async ({ page }) => {
  await page.route('**/api/**', (r) => r.fulfill(json({ code: 'UNAVAILABLE' }, 503)));
  await page.goto('/market');
  const bar = page.locator('.announce-banner.sev-warn');
  await expect(bar).toContainText('temporarily unavailable', { timeout: 20_000 });
  await expect(bar.getByRole('link', { name: 'View status' })).toHaveAttribute('href', '/status.html');
  await expect(page.locator('.pending-trade-nudge')).toHaveCount(0);
});

test('an offer far under the price is never "100% less"', async ({ page }) => {
  await stub(page, { '/api/buy-orders': [{ id: 1, itemId: 5, itemName: 'Wizard Hat', maxPrice: 5.25, quantity: 1, originalQuantity: 1, status: 'ACTIVE',
    createdAt: Date.now(), updatedAt: Date.now(), currentFloor: 1350, floorGap: 1344.75, queuePosition: 1 }] });
  await page.goto('/buy-orders');
  await expect(page.getByText('you offer 99% less')).toBeVisible({ timeout: 20_000 });
});

for (const width of [390, 1440]) {
  test(`home: what is under the auction stays put when it loads, name over price at the picture's edge, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    let open = () => {};
    const held = new Promise((r) => { open = () => r(undefined); });
    await stub(page, {}, { signedIn: false });
    await page.route(/\/api\/listings(\/featured)?(\?|$)/, async (r) => { await held; await r.fulfill(json([LOT, copy(12, 3)])); });
    await page.goto('/');
    const below = page.locator('.csfloat-home-journey');
    await expect(below).toBeAttached({ timeout: 20_000 });
    const gap = () => page.evaluate(() => /** @type {any} */ (document.querySelector('.csfloat-home-journey')).offsetTop - /** @type {any} */ (document.querySelector('.csfloat-home-tiles')).offsetTop);
    await page.waitForTimeout(500);
    const before = await gap();
    open();
    await expect(page.locator('a.home-auction')).toBeAttached({ timeout: 10_000 });
    expect(Math.abs((await gap()) - before)).toBeLessThan(2);
    const x = async (s) => (await page.locator(s).boundingBox())?.x || 0;
    expect(Math.abs((await x('.home-auction-name')) - (await x('.home-auction .plate')))).toBeLessThan(1);
  });
}

test('the market has no seller calculator, and the plain FAQ no second fee page', async ({ page }) => {
  await stub(page, {}, { signedIn: false });
  await page.goto('/market?q=zzzz');
  await expect(page.locator('.site-footer')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Fee Calculator')).toHaveCount(0);
  await page.goto('/faq');
  await expect(page.locator('.info-qa').first()).toBeVisible();
  await expect(page.getByTestId('faq-fee-tiles')).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Search FAQ' }).fill('fee');
  await expect(page.getByTestId('faq-fee-tiles')).toBeVisible();
});
