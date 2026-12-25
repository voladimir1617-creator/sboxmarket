// What a first-time visitor sees while the page is still arriving.
const { test, expect } = require('@playwright/test');

for (const file of ['app.js', 'utils.js', 'vendor/react-dom.production.min.js']) {
  test(`a page whose ${file} fails to load says so and offers a retry`, async ({ page }) => {
    let fail = true;
    await page.route(u => u.pathname === '/js/' + file, r =>
      fail ? r.fulfill({ status: 502, contentType: 'text/html', body: 'Bad gateway' }) : r.continue());
    await page.goto('/');
    await expect(page.getByRole('alert')).toContainText('did not finish loading');
    fail = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.locator('.csfloat-home-hero-title')).toBeVisible();
  });
}

test('icons hold their place before the icon font arrives', async ({ page }) => {
  let release;
  const held = new Promise(r => { release = r; });
  await page.route('**/fonts/material-symbols.woff2', async r => { await held; await r.continue(); });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/', { waitUntil: 'commit' });
  const icon = page.locator('.csfloat-home-hero-cta.primary .mi');
  await expect(icon).toBeVisible();
  // Without a fixed width the icon is as wide as the word "storefront" and
  // pushes the second button onto its own row.
  expect((await icon.boundingBox()).width).toBeCloseTo(18, 0);
  const tops = await page.locator('.csfloat-home-hero-cta').evaluateAll(els => els.map(e => e.getBoundingClientRect().top));
  expect(new Set(tops).size).toBe(1);
  release();
});
