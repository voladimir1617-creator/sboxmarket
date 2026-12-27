// @ts-check
// A sheet's buttons lie over the tab bar. The second tap of a double tap went
// to the tab under it once the sheet had closed, and opened another page.
const { test, expect } = require('@playwright/test');

test('a double tap on a sheet\'s button does not open the tab underneath', async ({ page }) => {
  await page.goto('/item/7');
  await page.locator('.item-buy-bar-buy').tap({ timeout: 20_000 });
  const cancel = page.locator('.cart-confirm-actions .btn').first();
  await expect(cancel).toHaveText('Cancel');
  await page.waitForTimeout(400); // the sheet has risen into place
  const box = await cancel.boundingBox();
  if (!box) throw new Error('no Cancel');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2 + 8;
  const under = await page.evaluate(([px, py]) => document.elementsFromPoint(px, py)
    .some((el) => el.classList.contains('csfloat-mobile-nav-link')), [x, y]);
  expect(under).toBe(true); // positive control: a tab really is under it
  await page.touchscreen.tap(x, y);
  await expect(page.locator('.cart-confirm-panel')).toHaveCount(0);
  await page.touchscreen.tap(x, y);
  await page.waitForTimeout(700);
  await expect(page).toHaveURL(/\/item\/7$/);
  // and the bar works again a moment later
  await page.touchscreen.tap(x, y);
  await expect(page).not.toHaveURL(/\/item\/7$/);
});
