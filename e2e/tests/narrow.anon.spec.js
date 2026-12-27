// @ts-check
// Narrow windows and phones: the header, the market tools, amounts and the
// site-wide line all fit. Every account answer is given here.
const { test, expect } = require('@playwright/test');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Bartholomew Featherstonehaugh III', signedIn: true, sessionEpoch: 0,
  emailVerified: true, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

async function start(page, { me = true, cur = 'CAD', path = '/market' } = {}) {
  await page.addInitScript((c) => localStorage.setItem('sb_currency', c), cur);
  if (me) {
    await page.route('**/api/**', (r) => (/\/api\/(listings|items|announcement|wallet\/transactions)/.test(r.request().url()) ? r.fallback() : r.fulfill(json({}))));
    await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
    await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 12345.67 })));
  }
  await page.goto(path);
  await expect(page.locator(me ? '.user-chip' : '.steam-btn')).toBeVisible({ timeout: 20_000 });
}
const right = (loc) => loc.evaluate((e) => e.getBoundingClientRect().right);
const over = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('desktop: the whole header is in the window with a long name and Canadian dollars', async ({ page }) => {
  await start(page);
  for (const width of [1020, 1100, 1140, 1180, 1240, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await right(page.locator('.user-chip')), `at ${width}`).toBeLessThanOrEqual(width);
    expect(await over(page), `at ${width}`).toBeLessThanOrEqual(0);
  }
});

test('the market search has room for a name at 1100', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await start(page, { cur: 'USD' });
  const w = await page.locator('.toolbar .search-input').evaluate((e) => e.clientWidth);
  expect(w).toBeGreaterThan(300);
});

for (const cur of ['CAD', 'BRL']) {
  test(`price ranges in ${cur} stay inside the side panel and read whole`, async ({ page }) => {
    await start(page, { me: false, cur });
    const edge = await right(page.locator('.sidebar'));
    for (const chip of await page.locator('.price-chip').all()) {
      expect(await right(chip)).toBeLessThanOrEqual(edge);
      expect(await chip.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
    }
  });
}

test.describe('phones', () => {
  test.use({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true });

  for (const me of [true, false]) {
    test(`the header and the tab bar fit 320 signed ${me ? 'in' : 'out'}`, async ({ page }) => {
      await start(page, { me });
      for (const width of [320, 340, 360]) {
        await page.setViewportSize({ width, height: 640 });
        expect(await right(page.locator(me ? '.user-chip' : '.steam-btn')), `at ${width}`).toBeLessThanOrEqual(width);
        expect(await right(page.locator('.csfloat-mobile-nav-link').last()), `at ${width}`).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => innerWidth)).toBe(width);
      }
    });
  }

  test('"Buy orders" stays in its own box at 320', async ({ page }) => {
    await start(page, { me: false });
    expect(await right(page.locator('.type-toggle-btn').last())).toBeLessThanOrEqual(await right(page.locator('.type-toggle')));
  });

  test('a discount stays on its own card at 320', async ({ page }) => {
    const item = { id: 1, name: 'Wizard Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 1249, steamPrice: 2498 };
    await page.route('**/api/listings?**', (r) => r.fulfill(json([1, 2].map((id) => ({ id, price: 1249, status: 'ACTIVE',
      listingType: 'BUY_NOW', sellerUserId: 2, sellerName: 'bob', listedAt: Date.now(), item: { ...item, id } })))));
    await start(page, { me: false });
    const tag = page.locator('.grid-card .grid-discount').first();
    await expect(tag).toBeVisible();
    expect(await right(tag)).toBeLessThanOrEqual(await right(page.locator('.grid-card').first()));
  });

  test('ready amounts are not broken inside the number at 320', async ({ page }) => {
    await start(page, { path: '/wallet' });
    const btns = page.locator('.wallet-preset-btn');
    await expect(btns.last()).toHaveText('$500');
    const lines = await btns.evaluateAll((els) => els.map((e) => {
      const g = document.createRange(); g.selectNodeContents(e);
      return new Set([...g.getClientRects()].map((r) => Math.round(r.y))).size;
    }));
    expect(lines).toEqual([1, 1, 1, 1, 1]);
  });

  test('the four figures over the transactions line up, each on one line, at 320', async ({ page }) => {
    await page.route('**/api/wallet/transactions**', (r) => r.fulfill(json([{ id: 1, type: 'DEPOSIT', status: 'COMPLETED', amount: 16168.64,
      description: 'Card deposit', createdAt: Date.now() - 1000 }])));
    await start(page, { path: '/profile/transactions' });
    await expect(page.locator('.admin-stat')).toHaveCount(4);
    const at = (sel, side) => page.locator(sel).evaluateAll((els, s) => els.map((e) => Math.round(e.getBoundingClientRect()[s])), side);
    expect(new Set(await at('.admin-stat-label', 'left')).size).toBe(1);
    expect(new Set(await at('.admin-stat-val', 'right')).size).toBe(1);
    for (const h of await at('.admin-stat', 'height')) expect(h).toBeLessThan(32);
    expect(await over(page)).toBeLessThanOrEqual(0);
  });

  test('a site-wide line of a hundred letters takes a small part of a phone', async ({ page }) => {
    await page.route('**/api/announcement', (r) => r.fulfill(json({ announcement: { id: -1, severity: 'INFO', createdAt: 0, expiresAt: null,
      message: 'This is a demo of SkinBox. The listings, sellers and sales are samples, and no real money moves here.' } })));
    await page.setViewportSize({ width: 390, height: 844 });
    await start(page);
    const banner = page.locator('.announce-banner');
    expect((await banner.boundingBox())?.height).toBeLessThanOrEqual(76);
    await banner.getByRole('button').tap();
    await expect(banner).toHaveCount(0);
  });
});
