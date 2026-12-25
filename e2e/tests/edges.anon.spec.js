// @ts-check
const { test, expect } = require('@playwright/test');

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
});

const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
// Rewrites one field wherever it appears in a JSON answer.
async function rewrite(page, url, change) {
  await page.route(url, async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    const walk = (o) => { if (o && typeof o === 'object') { change(o); Object.values(o).forEach(walk); } };
    walk(body);
    await r.fulfill({ response: res, json: body });
  });
}

for (const width of [390, 1280]) {
  test(`a seller name with no spaces does not push the item page sideways at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    // 32 characters is as long as a Steam name gets.
    await rewrite(page, '**/api/listings/item/9', (o) => { if (o.sellerName) o.sellerName = 'W'.repeat(32); });
    await page.goto('/item/9');
    await expect(page.locator('.seller-trust-name')).toContainText('WWWW');
    expect(await sideways(page)).toBeLessThanOrEqual(0);
  });
}

test('an item name with no spaces wraps in the phone Database list', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await rewrite(page, '**/api/database**', (o) => { if (o.name && o.category) o.name = 'Wintercoat'.repeat(6); });
  await page.goto('/db');
  await expect(page.locator('a.db-name').first()).toContainText('WintercoatWintercoat');
  expect(await sideways(page)).toBeLessThanOrEqual(0);
});

test('the currency chip follows a change made in another tab, like the prices do', async ({ context }) => {
  const one = await context.newPage();
  const two = await context.newPage();
  const chip = (p) => p.locator('[aria-label^="Currency selector"]').first();
  const pick = async (p, code) => { await chip(p).click(); await p.getByRole('option', { name: new RegExp(code) }).first().click(); };
  await one.goto('/item/9'); await two.goto('/item/9');
  await expect(one.locator('.modal-stat-val').first()).toContainText('$');
  await pick(one, 'EUR');
  await expect(chip(one)).toContainText('EUR');
  await pick(two, 'JPY');
  await expect(one.locator('.modal-stat-val').first()).toContainText('¥');
  await expect(chip(one)).toContainText('JPY');
});
