// @ts-check
const { test, expect } = require('@playwright/test');

// Round 38: the Watchlist said "alert on its way" for a bid, an owner met a
// dead Buy button, and the watched items began below the phone's first screen.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Watcher', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdEFGH' };
const DAY = 86_400_000;
const hat = (id, name, lowestPrice, category = 'Hats') => ({ id, name, rarity: 'Standard', category, lowestPrice, supply: 1, totalSold: 0, isListed: true });
const copy = (id, item, price, more = {}) => ({ id, price, listingType: 'BUY_NOW', status: 'ACTIVE', sellerName: 's', sellerUserId: 90, listedAt: Date.now(), item, ...more });
const bid = (id, item, currentBid) => copy(id, item, currentBid, { currentBid, bidCount: 3, listingType: 'AUCTION', expiresAt: Date.now() + DAY });

async function stub(page, routes) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => {
    const path = new URL(r.request().url()).pathname;
    return r.fulfill(json(path in routes ? routes[path] : {}));
  });
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
const A = hat(1, 'Bid Hat', 8.4), B = hat(2, 'Own Hat', 1, 'Boots'), C = hat(3, 'Shop Hat', 3, 'Shirts'), D = hat(4, 'Lone Auction', 1, 'Pants');
const alert = (id, targetPrice, status = 'ACTIVE') => ({ id, itemId: id, targetPrice, status });
const watch = async (page) => {
  await page.addInitScript(() => { try { localStorage.setItem('sb_watchlist', '[1,2,3,4]'); } catch (_) {} });
  await stub(page, {
    '/api/watchlist': [1, 2, 3, 4],
    '/api/items/batch': [A, B, C, D],
    '/api/listings': [bid(11, A, 1.09), copy(12, A, 8.4), copy(21, B, 1, { sellerUserId: 1 }), copy(31, C, 3), bid(41, D, 1)],
    '/api/watchlist/alerts': [alert(1, 2), alert(2, 2), alert(3, 5), alert(4, 2)],
  });
};

test('an alert is only "on its way" for a buy-now copy of someone else', async ({ page }) => {
  await watch(page);
  await page.goto('/watchlist');
  const row = (name) => page.locator('.wl-alert-row', { hasText: name });
  await expect(row('Bid Hat')).toContainText('buy now from $8.40', { timeout: 20_000 });
  await expect(row('Own Hat')).toContainText('only your own listing');
  await expect(row('Lone Auction')).toContainText('auction at $1.00, alerts follow buy-now prices');
  await expect(row('Shop Hat')).toContainText('reached, alert on its way');
  await expect(page.getByText('on its way')).toHaveCount(1);
  await expect(page.getByText('Alert hit')).toHaveCount(1);
  await expect(page.locator('.wl-cell', { hasText: 'Shop Hat' })).toContainText('Alert hit');
});

test('"Add" counts what it adds, and Clear all sits behind More', async ({ page }) => {
  await watch(page);
  await page.goto('/watchlist');
  await expect(page.getByRole('button', { name: 'Add 1 buy-now item to cart' })).toBeVisible({ timeout: 20_000 });
  const clear = page.getByRole('button', { name: 'Clear all', exact: true });
  const more = page.locator('summary', { hasText: /^More$/ });
  await expect(clear).toBeHidden();
  await more.click();
  await expect(clear).toBeVisible();
  await expect(page.getByRole('link', { name: /CSV/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(clear).toBeHidden();
  await expect(more).toBeFocused();
  await more.click();
  await page.locator('h1').first().click();
  await expect(clear).toBeHidden();
  // Said no: the menu is shut and the keyboard is back on More.
  await more.click();
  await clear.click();
  await page.locator('dialog.ask').getByRole('button', { name: 'Keep watchlist' }).click();
  await expect(clear).toBeHidden();
  await expect(more).toBeFocused();
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the first watched item starts in the upper half, the alerts are one closed line', async ({ page }) => {
    await watch(page);
    await page.goto('/watchlist');
    const first = page.locator('.wl-cell').first();
    await expect(first).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.wl-alerts-sum')).toContainText('4 watching');
    expect((await first.boundingBox())?.y).toBeLessThan(420);
    await expect(page.locator('.wl-alert-row').first()).toBeHidden();
    await page.locator('.wl-alerts-sum').click();
    await expect(page.locator('.wl-alert-row').first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  });

  test('the bar on your own listing says so and leads to My Stall', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 640 });
    await own(page);
    await page.goto('/item/2');
    const bar = page.locator('.item-buy-bar');
    await expect(bar).toContainText('This is your listing', { timeout: 20_000 });
    await expect(bar.getByRole('link', { name: 'Manage' })).toHaveAttribute('href', '/me/stall');
    await expect(bar.getByRole('button')).toHaveCount(0);
  });
});

const own = (page) => stub(page, {
  '/api/items/2': B,
  '/api/listings/item/2': [bid(20, B, 0.5), copy(21, B, 1, { sellerUserId: 1 }), copy(22, B, 1.5)],
});

test('your own cheapest listing shows Manage, not a dead Buy, and offers the next copy', async ({ page }) => {
  await own(page);
  await page.goto('/item/2');
  const rail = page.getByTestId('own-listing');
  await expect(rail).toContainText('This is your listing', { timeout: 20_000 });
  await expect(rail.getByRole('link', { name: 'Manage in My Stall' })).toHaveAttribute('href', '/me/stall');
  await expect(page.locator('.item-rail-actions-buy')).toHaveCount(0);
  await rail.getByRole('button', { name: 'Buy the next copy · $1.50' }).click();
  await expect(page.locator('dialog, [role="dialog"]').last()).toContainText('$1.50');
});

test('the price alert box on an item compares with buy-now copies of others', async ({ page }) => {
  await own(page);
  await page.goto('/item/2');
  await page.getByRole('button', { name: /Set price alert/i }).first().click({ timeout: 20_000 });
  await expect(page.getByText('Current floor $1.50', { exact: false })).toBeVisible();
  await page.getByLabel('Price alert target (USD)').fill('1.20');
  await expect(page.getByText("We'll ping you when someone else's buy-now listing drops to $1.20 or lower.")).toBeVisible();
});

test('Stop all auto-raises sits behind More on Active Bids', async ({ page }) => {
  await stub(page, { '/api/bids/my-active': [{ id: 1, listingId: 77, itemId: 5, itemName: 'Raise Hat', amount: 3, maxAmount: 9, kind: 'AUTO', status: 'WINNING',
    listingCurrentBid: 3, listingExpiresAt: Date.now() + DAY, createdAt: Date.now() }] });
  await page.goto('/profile/autobids');
  const more = page.locator('summary', { hasText: /^More$/ });
  await expect(more).toBeVisible({ timeout: 20_000 });
  const stop = page.getByRole('button', { name: 'Stop all auto-raises' });
  await expect(stop).toBeHidden();
  await more.click();
  await stop.click();
  await expect(page.locator('dialog.ask')).toContainText('Stop auto-raising on all 1');
});
