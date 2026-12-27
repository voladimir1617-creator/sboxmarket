// @ts-check
const { test, expect } = require('@playwright/test');

// Pages that must not jump, legal tabs on a phone, and a Bid button that stops
// with its auction (2026-12-27). Slow or missing answers are given here.
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const signIn = (page) => page.request.get('/api/auth/steam/dev-login?userId=3&next=/', { maxRedirects: 0 });

async function watchShift(page) {
  await page.addInitScript(() => {
    window.__shift = 0;
    new PerformanceObserver((l) => l.getEntries().forEach((e) => { window.__shift += e.value; }))
      .observe({ type: 'layout-shift', buffered: true });
  });
}
const shift = async (page) => { await page.waitForTimeout(500); return page.evaluate(() => window.__shift); };

for (const width of [390, 768, 1440]) {
  test(`Analytics does not jump when "What buyers see" is late (${width})`, async ({ page }) => {
    await signIn(page);
    await page.setViewportSize({ width, height: 900 });
    await watchShift(page);
    await page.route('**/api/listings/my-stall/analytics', (r) => r.fulfill({ json: Array.from({ length: 8 }, (_, i) =>
      ({ listingId: 900 + i, itemId: 1 + i, itemName: 'Hat ' + i, price: 5, floorPrice: 4, views: 3, itemSold30d: 2 })) }));
    await page.route('**/api/listings/stall/3', async (r) => {
      await wait(1000);
      const res = await r.fetch(), body = await res.json();
      await r.fulfill({ response: res, json: { ...body, seller: { ...body.seller, typicalResponseMs: 7200000, responseRatePct: 62 } } });
    });
    await page.goto('/me/stall/analytics');
    await expect(page.locator('.an-table')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('What buyers see')).toBeVisible();
    expect(await shift(page)).toBeLessThan(0.02);
  });
}

test('Analytics still opens when "What buyers see" never answers', async ({ page }) => {
  await signIn(page);
  await page.route('**/api/listings/my-stall/analytics', (r) => r.fulfill({ json: [{ listingId: 900, itemId: 1, itemName: 'Hat', price: 5, floorPrice: 4, views: 3, itemSold30d: 2 }] }));
  await page.route('**/api/listings/stall/3', () => {});
  await page.goto('/me/stall/analytics');
  await expect(page.locator('.an-table')).toBeVisible({ timeout: 20_000 });
});

test('Developers does not jump on a phone when the keys land', async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await watchShift(page);
  await page.route('**/api/api-keys', async (r) => { await wait(500); await r.fulfill({ json: [] }); });
  await page.goto('/profile/developers');
  await expect(page.getByText('No API keys yet.')).toBeVisible({ timeout: 20_000 });
  expect(await shift(page)).toBeLessThan(0.02);
});

test('the Cookie Policy does not jump when the typeface lands', async ({ page }) => {
  await watchShift(page);
  await page.route(/\.woff2/, async (r) => { await wait(400); await r.continue(); });
  await page.goto('/legal/cookies.html');
  expect(await shift(page)).toBeLessThan(0.02);
});

for (const doc of ['terms', 'privacy', 'refunds', 'trade-safety', 'disclaimer', 'acceptable-use', 'cookies', 'responsible-disclosure']) {
  test(`the ${doc} tab is in view on a phone`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/legal/${doc}.html`);
    await expect(page.locator('.doc-rail [aria-current="page"]')).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });
}

test("a copy's Bid button stops when its auction does", async ({ page }) => {
  const now = Number(Date.parse((await page.request.get('/api/health')).headers().date)) || Date.now();
  const item = { id: 4991, name: 'Closing Cap', category: 'Hats', rarity: 'Standard', imageUrl: null, supply: 1, lowestPrice: 5 };
  const row = { id: 7001, price: 5, currentBid: 6, bidCount: 2, status: 'ACTIVE', listingType: 'AUCTION', sellerName: 'sam', sellerUserId: 2,
    listedAt: now - 86400_000, expiresAt: now + 9000, item };
  await page.route('**/api/listings/item/4991*', (r) => r.fulfill({ json: [row] }));
  await page.goto('/item/4991');
  const actions = page.locator('.listing-actions');
  await expect(actions.getByRole('button', { name: 'Bid', exact: true })).toBeEnabled();
  await expect(actions.getByRole('button', { name: 'Ended' })).toBeDisabled({ timeout: 14_000 });
  await expect(actions.getByRole('button', { name: 'Bid', exact: true })).toHaveCount(0);
});
