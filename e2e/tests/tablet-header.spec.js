const { test, expect } = require('@playwright/test');

// The tab bar ends at 760px. From 761 to 900 the header links were hidden too,
// so a small tablet had no way to reach Market or the Database, and from 901 to
// about 970 the signed-in header pushed the whole page sideways.
for (const width of [761, 768, 900, 901, 960, 1001]) {
  test(`at ${width}px the header shows its links and fits the screen`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/market');
    await expect(page.locator('.user-chip')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.wallet-btn')).toBeVisible();
    const links = page.locator('.nav-links .nav-link');
    await expect(links.first()).toBeVisible();
    await expect(links.last()).toBeVisible();
    const m = await page.evaluate(() => ({
      over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      lastLink: [...document.querySelectorAll('.nav-links .nav-link')].pop().getBoundingClientRect().right,
      tools: document.querySelector('.nav-right').getBoundingClientRect().left,
    }));
    expect(m.over).toBeLessThanOrEqual(0);
    expect(m.lastLink).toBeLessThanOrEqual(m.tools);
  });
}

test('a small tablet keeps each listing on one line', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await page.goto('/item/18');
  const row = page.locator('.modal-listing-row').first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  const [price, buy] = await Promise.all([
    row.locator('.listing-cost').boundingBox(),
    row.locator('.buy-btn').first().boundingBox(),
  ]);
  expect(Math.abs((price.y + price.height / 2) - (buy.y + buy.height / 2))).toBeLessThanOrEqual(4);
});
