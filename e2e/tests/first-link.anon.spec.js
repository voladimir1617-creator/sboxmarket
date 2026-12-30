// @ts-check
const { test, expect } = require('@playwright/test');

// What a stranger sees from an ad or a stale shared link.
for (const [name, path] of [['a removed item', '/item/999999'], ['a wrong address', '/no-such-page']]) {
  test(`${name} still offers live listings to a first-time visitor`, async ({ page }) => {
    await page.goto(path);
    const rail = page.getByRole('region', { name: 'Listings on the market now' });
    await expect(rail).toBeVisible({ timeout: 20_000 });
    // One card per item, not the same skin twice.
    const items = await rail.locator('a[href^="/item/"]').evaluateAll(els => els.map(e => e.getAttribute('href')));
    expect(items.length).toBeGreaterThan(0);
    expect(new Set(items).size).toBe(items.length);
  });
}

test('the front page says who pays the fee and leads a seller to Sell', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.csfloat-home-metrics')).toContainText(/2%\s*fee, paid by the seller/);
  await page.locator('.csfloat-home-hero').getByRole('link', { name: 'Sell skins' }).click();
  await expect(page).toHaveURL(/\/sell$/);
  await expect(page.locator('#main').getByRole('button', { name: /Sign in/ }).first()).toBeVisible();
});
