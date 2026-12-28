// @ts-check
// Round 43: the public pages a visitor judges the site by. Fees, Sell before
// signing in, a seller's head, and the item page on a tablet.
const { test, expect } = require('@playwright/test');
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const DAY = 86400_000;
const box = async (l) => { const b = await l.boundingBox(); if (!b) throw new Error('not drawn'); return b; };

for (const width of [320, 390, 768, 1440]) {
  test(`Fees opens on the figures, then a worked sale, then the questions, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/fees');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fees', { timeout: 15_000 });
    await expect(page).toHaveTitle('Fees · SkinBox');
    const figures = page.getByTestId('faq-fee-tiles');
    await expect(figures).toContainText(/2%\s*Selling fee/);
    await expect(figures).toContainText(/0%\s*Buying fee/);
    await expect(figures).toContainText(/At cost\s*Wallet deposits/);
    const example = page.getByTestId('faq-fee-example');
    await expect(example).toHaveText('Sell for $100.00, get $98.00.');
    const first = page.locator('.info-qa').first();
    await expect(first).toContainText('What does SkinBox charge?');
    await expect(page.locator('.info-qa')).toHaveCount(5);
    expect((await box(figures)).y).toBeLessThan((await box(example)).y);
    expect((await box(example)).y).toBeLessThan((await box(first)).y);
    await expect(page.getByRole('textbox', { name: 'Search FAQ' })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });

  test(`Sell, signed out, asks once and shows what a sale pays, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/sell');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sell your s&box skins', { timeout: 15_000 });
    await expect(page.getByRole('main').getByRole('button', { name: /Sign in/ })).toHaveCount(1);
    await expect(page.getByText('Sign in required')).toHaveCount(0);
    await expect(page.locator('.sell-sum')).toContainText(/Your price\s*\$10\.00\s*2% fee\s*−\$0\.20\s*You get\s*\$9\.80/);
    await expect(page.locator('.sell-sum .is-total')).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });
}

test('a seller head: four figures in white on one row, the rest one quiet line', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route('**/api/listings/stall/9', (r) => r.fulfill(json({ seller: { id: 9, displayName: 'dave', completedTrades: 12, failedTrades: 1, completionRate: 92,
    soldLast7d: 3, soldLast30d: 5, followerCount: 1, joinedAt: Date.now() - 70 * DAY, lastSeenAt: Date.now() - 3 * 3600_000, lastListedAt: Date.now() - DAY, lastSoldAt: Date.now() - 5 * DAY }, listings: [], count: 18 })));
  await page.goto('/stall/9');
  await expect(page.locator('.stall-stat-label')).toHaveText(['Trades completed', 'Completion', 'Last sale', 'Active listings'], { timeout: 15_000 });
  const vals = await page.locator('.stall-stat-val').evaluateAll((l) => l.map((e) => [Math.round(e.getBoundingClientRect().y), getComputedStyle(e).color].join()));
  expect(new Set(vals).size, vals.join(' | ')).toBe(1);
  const facts = page.locator('.stall-facts');
  await expect(facts).toContainText(/Payment held in escrow\s*Joined 70d ago\s*Last seen 3h ago\s*1 follower$/);
  expect((await box(facts)).height).toBeLessThan(30);
});

for (const [width, height] of [[768, 1024], [820, 1180]]) {
  test(`an item on an upright tablet leaves no hole under its picture, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    // The pictures live on Steam's servers; any square one will do here.
    await page.route((u) => u.hostname.includes('steam'), (r) => r.fulfill({ status: 200, contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="teal"/></svg>' }));
    await page.goto('/item/4');
    await expect(page.locator('.item-rail-actions-buy')).toBeInViewport({ ratio: 1, timeout: 20_000 });
    await expect(page.locator('.item-price .accent')).toBeInViewport({ ratio: 1 });
    const pic = await box(page.locator('.modal-preview'));
    const panel = await box(page.locator('.item-panel'));
    expect(pic.width).toBeCloseTo(panel.width, 0);
    expect(panel.y - pic.y - pic.height).toBeLessThan(60);
    // The seller stands beside the price, not under it.
    const seller = await box(page.locator('.item-panel .delivery-expectation'));
    expect(seller.x).toBeGreaterThan(width / 2);
    expect(seller.y - panel.y).toBeLessThan(20);
    // The whole square picture is in the plate.
    const img = await box(page.locator('.modal-preview .item-img'));
    expect(img.height).toBeLessThanOrEqual(pic.height + 1);
    expect(img.width).toBeCloseTo(img.height, 0);
  });
}

for (const width of [320, 390]) {
  test(`the market head on a phone is two lines, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/market');
    const trust = page.locator('.results-trust');
    await expect(trust).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.results-meta strong').first()).toHaveText(/\d/);
    expect((await box(trust)).height).toBeLessThan(30);
    const count = await box(page.locator('.results-meta'));
    const save = await box(page.getByRole('button', { name: 'Save search' }));
    expect(count.height).toBeLessThan(30);
    expect(Math.abs(count.y + count.height / 2 - save.y - save.height / 2)).toBeLessThan(6);
  });
}

test('a seller with one trade shows no dashes for the times nobody has measured', async ({ page }) => {
  await page.route('**/api/sellers/trust*', (r) => {
    const ids = (new URL(r.request().url()).searchParams.get('ids') || '').split(',');
    return r.fulfill(json(Object.fromEntries(ids.map((id) => [id, { sellerUserId: +id, completedTrades: 1, failedTrades: 0, completionRate: 100,
      medianShipMs: null, medianDeliveryMs: null, memberSince: Date.now() - 70 * DAY, lastSeenAt: null, rating: null, reviewCount: 0 }]))));
  });
  await page.goto('/item/4');
  const card = page.getByTestId('seller-trust');
  await expect(card.locator('[data-stat="rate"]')).toContainText('100%', { timeout: 20_000 });
  await expect(card.locator('[data-stat]')).toHaveCount(2);
  await expect(card).not.toContainText('–');
});
