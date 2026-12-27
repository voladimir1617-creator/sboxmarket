// @ts-check
const { test, expect } = require('@playwright/test');

/* The first paint waits only for what it is drawn from. The app's code and the
   sheets of the pages behind it come later, and the app waits for those sheets. */
test('the front page is drawn while the app and the other sheets are still on their way', async ({ page }) => {
  let release;
  const held = new Promise((ok) => { release = ok; });
  await page.route(/\/js\/(app|main|api)\.js/, async (r) => { await held; await r.continue(); });
  let releaseSheet;
  const sheet = new Promise((ok) => { releaseSheet = ok; });
  await page.route(/\/css\/sell\.css/, async (r) => { await sheet; await r.continue(); });

  await page.goto('/', { waitUntil: 'commit' });
  const title = page.locator('.boot-skel .csfloat-home-hero-title');
  await expect(title).toBeVisible({ timeout: 10_000 });
  // In its own typeface from the start, so nothing is redrawn or moved.
  expect(await page.evaluate(() => document.fonts.check('1em Archivo'))).toBe(true);
  await expect.poll(() => page.evaluate(() => performance.getEntriesByName('first-contentful-paint').length)).toBe(1);

  // All of the app is in, one sheet is not: it must not draw without it.
  release();
  await page.waitForResponse(/\/js\/app\.js/);
  await page.waitForTimeout(1000);
  await expect(page.locator('.boot-skel')).toHaveCount(1);
  releaseSheet();
  await expect(page.locator('.boot-skel')).toHaveCount(0, { timeout: 15_000 });
});

test('words that wait for their typeface show without it when it does not come', async ({ page }) => {
  await page.route(/archivo-latin\.woff2/, () => {}); // never answered
  await page.route(/\/js\/main\.js/, () => {});
  await page.goto('/', { waitUntil: 'commit' });
  const title = page.locator('.boot-skel .csfloat-home-hero-title');
  await expect(title).toBeHidden();
  await expect(title).toBeVisible({ timeout: 5_000 });
});
