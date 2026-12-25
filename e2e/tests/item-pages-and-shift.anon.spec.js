const { test, expect } = require('@playwright/test');

/** An item with more listings than one answer holds, and pages that must not
 *  jump when their data lands. */
const row = (id, price) => ({
  id, price, status: 'ACTIVE', listingType: 'BUY_NOW', sellerName: 'SkinBox', sellerUserId: null, listedAt: Date.now(),
  item: { id: 4990, name: 'Popular Cap', category: 'Hats', rarity: 'Standard', imageUrl: null, supply: 230, lowestPrice: 5 }
});

test('the item page asks on until it holds every listing', async ({ page }) => {
  await page.route('**/api/listings/item/4990*', (r) => {
    const second = new URL(r.request().url()).searchParams.get('page') === '1';
    return r.fulfill({ json: Array.from({ length: second ? 30 : 200 }, (_, i) => row((second ? 2000 : 1000) + i, second ? 6 : 5)) });
  });
  await page.goto('/item/4990');
  await expect(page.locator('#active-listings')).toHaveText('Active listings (230)', { timeout: 20_000 });
});

for (const path of ['/item/99999', '/stall/2']) {
  test(`${path} does not jump when its answer lands`, async ({ page }) => {
    await page.addInitScript(() => {
      window.__shift = 0;
      new PerformanceObserver((l) => l.getEntries().forEach((e) => { window.__shift += e.value; }))
        .observe({ type: 'layout-shift', buffered: true });
    });
    // Slow answers, so the loading frame is really painted.
    await page.route('**/api/**', async (r) => { await new Promise((ok) => setTimeout(ok, 400)); await r.continue().catch(() => {}); });
    await page.goto(path);
    if (path === '/stall/2') await expect(page.locator('.stall-name')).toBeVisible({ timeout: 20_000 });
    else await expect(page.getByRole('heading', { level: 1, name: 'Item not found' })).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__shift)).toBeLessThan(0.02);
  });
}
