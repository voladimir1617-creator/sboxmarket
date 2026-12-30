// @ts-check
const { test, expect } = require('@playwright/test');

/**
 * What a visitor tripped over on the live site: pictures that stayed blank for
 * seconds with nothing saying so, emoji standing in for a missing picture, a
 * $0.25 protection fee offered on a $0.15 item, a Sell page that asked for a
 * sign-in without saying what selling takes, and a purchase that left the
 * buyer to find the trade alone.
 */

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
// Real-sized: the page treats a picture under 10px as Steam's "no picture" pixel.
const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#567"/></svg>';
const signIn = (page, id) => page.request.get(`/api/auth/steam/dev-login?userId=${id}&next=/`);
const PICTURES = /\/economy\/image\//;

/** Stub one player's listing at a price, so a buy never touches real rows. */
async function stubItem(page, price) {
  const id = 535353;
  const item = { id, name: 'Walk Test Hat', category: 'Hats', rarity: 'Standard', steamPrice: null, lowestPrice: price };
  await page.route(`**/api/items/${id}`, (r) => r.fulfill(json(item)));
  await page.route(`**/api/listings/item/${id}*`, (r) => r.fulfill(json([
    { id: 9931, listingType: 'BUY_NOW', status: 'ACTIVE', price, sellerUserId: 999, sellerName: 'StubSeller', listedAt: Date.now(), item },
  ])));
  return id;
}

/** Buying and buy orders both need a trade URL on the account. */
async function withTradeUrl(page) {
  await page.route('**/api/auth/steam/me', async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...(await res.json()), tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=E2eSetup1' } });
  });
}

test.describe('item pictures', () => {
  test('a card asks for a picture near its own size and shows a wait until it lands', async ({ page }) => {
    let release;
    const held = new Promise((ok) => { release = ok; });
    await page.route(PICTURES, async (r) => { await held; await r.fulfill({ contentType: 'image/svg+xml', body: PICTURE }); });
    await page.goto('/market');
    const plate = page.locator('.grid-thumb').filter({ has: page.locator('img.item-img') }).first();
    const img = plate.locator('img.item-img');
    await expect(img).toHaveClass(/loading/, { timeout: 15_000 });
    expect(await plate.evaluate((el) => getComputedStyle(el, '::before').animationName)).toBe('plate-wait');

    const srcset = await img.getAttribute('srcset');
    expect(srcset).toMatch(/192x192 192w/);
    expect(srcset).toMatch(/512x512 512w/);

    release();
    await expect(img).toHaveClass(/loaded/);
    // A ~250px card on a 1x screen takes the 256 file, not the 218 KB one.
    expect(await img.evaluate((el) => /** @type {HTMLImageElement} */ (el).currentSrc)).toMatch(/\/256x256$/);
    expect(await plate.evaluate((el) => getComputedStyle(el, '::before').animationName)).toBe('none');
  });

  test('a picture that will not load is drawn as an outline, not an emoji', async ({ page }) => {
    await page.route(PICTURES, (r) => r.abort());
    await page.goto('/market');
    const poster = page.locator('.grid-thumb .item-poster').first();
    await expect(poster.locator('svg.item-poster-art')).toBeVisible({ timeout: 15_000 });
    expect(await poster.innerText()).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});

test.describe('signed-out pages', () => {
  test('Sell says how selling works before it asks for a sign-in', async ({ page }) => {
    await page.goto('/sell');
    const steps = page.getByTestId('sell-signed-out-steps');
    await expect(steps.getByRole('heading', { name: 'How selling works' })).toBeVisible({ timeout: 15_000 });
    await expect(steps.getByRole('listitem')).toHaveCount(3);
    await expect(steps).toContainText('2% fee');
  });

  test('Affiliate offers one button to write to, not a filled-in email box', async ({ page }) => {
    await page.goto('/affiliate');
    await expect(page.getByText('Email affiliate@skinbox.market')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('main input[readonly]')).toHaveCount(0);
  });
});

test.describe('buying', () => {
  test('protection is not offered when its fee is more than the item', async ({ page }) => {
    await signIn(page, 5);
    const id = await stubItem(page, 0.15);
    // Short of the price, the dialog offers a top-up instead of extras.
    await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 50, currency: 'USD' })));
    await page.goto(`/item/${id}`);
    await page.locator('.item-rail-actions-buy').first().click({ timeout: 15_000 });
    const dialog = page.getByRole('dialog', { name: 'Confirm purchase' });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toContainText('Trade Protection');
  });

  // It can't be chosen here: the trade offers it, with its terms (trust-copy.spec.js).
  test('the dialog leaves protection to the trade, also on an item worth protecting', async ({ page }) => {
    await signIn(page, 5);
    const id = await stubItem(page, 3);
    // Short of the price, the dialog offers a top-up instead of extras.
    await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 50, currency: 'USD' })));
    await page.goto(`/item/${id}`);
    await page.locator('.item-rail-actions-buy').first().click({ timeout: 15_000 });
    const dialog = page.getByRole('dialog', { name: 'Confirm purchase' });
    await expect(dialog).toContainText('Sent within');
    await expect(dialog).not.toContainText('Trade Protection');
  });

  test('the bought message links to the trade', async ({ page }) => {
    await signIn(page, 5);
    const id = await stubItem(page, 3);
    await withTradeUrl(page);
    await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 50, currency: 'USD' })));
    await page.route('**/api/listings/9931/buy*', (r) => r.fulfill(json({ success: true, newBalance: 47, tradeId: 77 })));
    await page.goto(`/item/${id}`);
    await page.locator('.item-rail-actions-buy').first().click({ timeout: 15_000 });
    await page.getByRole('dialog', { name: 'Confirm purchase' }).getByRole('button', { name: /^Confirm purchase/ }).click();
    const link = page.getByRole('link', { name: 'Follow the trade' });
    await expect(link).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(/\/profile\/trades$/);
  });
});

test.describe('account pages', () => {
  test('Buy Orders has one create button, and the picker thumbnails sit on their plates', async ({ page }) => {
    await signIn(page, 6);
    await page.route('**/api/buy-orders*', (r) => (r.request().method() === 'GET' ? r.fulfill(json([])) : r.abort()));
    await withTradeUrl(page);
    await page.goto('/buy-orders');
    await expect(page.getByText('No buy orders yet')).toBeVisible({ timeout: 15_000 });
    const create = page.getByRole('button', { name: /create/i });
    await expect(create).toHaveCount(1);
    await expect(create).toBeEnabled();
    await create.click();
    await expect(page.getByText('No buy orders yet')).toHaveCount(0);
    await expect(page.locator('.buyorder-picker .db-thumb.plate').first()).toBeVisible();
  });
});
