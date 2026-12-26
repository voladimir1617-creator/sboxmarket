// @ts-check
const { test, expect } = require('@playwright/test');

/* A 1280x600 laptop window: buttons that matter stay in view and uncovered. */
test.use({ viewport: { width: 1280, height: 600 } });
test.beforeEach(({ page }) => page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'accepted'); } catch (_) {} }));

const signIn = (page) => page.goto('/api/auth/steam/dev-login?userId=1&next=/market');
/** The element's middle is on screen and nothing else lies over it. */
const reachable = (loc) => loc.evaluate((e) => {
  const r = e.getBoundingClientRect();
  const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return r.top >= 0 && r.bottom <= innerHeight && !!top && e.contains(top);
});

test('the buy dialog keeps Cancel and the way on in view', async ({ page }) => {
  await signIn(page);
  await page.goto('/item/38');
  await page.locator('.item-rail-actions-buy').first().click();
  const buttons = page.locator('.cart-confirm-actions .btn');
  await expect(buttons.first()).toBeVisible();
  await page.waitForTimeout(300);
  for (const b of await buttons.all()) expect(await reachable(b)).toBe(true);
});

test('nothing covers the price alert\'s close button', async ({ page }) => {
  await signIn(page);
  await page.goto('/item/18');
  await page.getByRole('button', { name: /Set Price Alert/i }).first().click();
  const close = page.locator('.item-alert-row .btn-ghost').last();
  await close.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  expect(await reachable(close)).toBe(true);
});

test('Logout is in view as soon as the account menu opens', async ({ page }) => {
  await signIn(page);
  await page.locator('.user-chip').click();
  await page.waitForTimeout(300);
  expect(await reachable(page.getByRole('menuitem', { name: 'Logout' }))).toBe(true);
});

test('the item picture fills its plate, so no cut floats inside it', async ({ page }) => {
  await page.goto('/item/9');
  const plate = await page.locator('.item-page .modal-preview').boundingBox();
  expect(Math.abs((plate?.width || 0) - (plate?.height || 1))).toBeLessThan(2);
});
