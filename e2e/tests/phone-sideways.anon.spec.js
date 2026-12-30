// @ts-check
// Phones: fields on a phone held sideways, the notch, and the round cookie
// button that lay over Buy.
const { test, expect } = require('@playwright/test');

test.describe('phone held sideways', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  for (const path of ['/market', '/item/28', '/db']) {
    test(`fields are 16px on ${path}, so iOS does not zoom`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator('input:visible, select:visible').first()).toBeVisible({ timeout: 20_000 });
      const small = await page.evaluate(() => [...document.querySelectorAll(
        'input:not([type="checkbox"], [type="radio"], [type="range"], [type="hidden"]), select, textarea')]
        .filter((el) => el.checkVisibility() && parseFloat(getComputedStyle(el).fontSize) < 16)
        .map((el) => el.ariaLabel || el.className));
      expect(small).toEqual([]);
    });
  }

  test('nothing sits under the notch, and Buy clears the home bar', async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { left: 59, right: 59, bottom: 21 } });
    await page.goto('/item/7');
    const buy = page.locator('.item-buy-bar-buy');
    await expect(buy).toBeVisible({ timeout: 20_000 });
    for (const s of ['.nav-logo', '.modal-breadcrumb', '.item-buy-bar-price']) {
      expect((await page.locator(s).first().boundingBox())?.x, s).toBeGreaterThanOrEqual(59);
    }
    const b = await buy.boundingBox();
    expect(b && b.y + b.height).toBeLessThanOrEqual(390 - 21);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });
});

for (const [width, height] of [[667, 375], [844, 390], [932, 430]]) {
  test(`the picture and the price stand side by side at ${width}x${height}`, async ({ browser }) => {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: true, isMobile: true });
    await page.goto('/item/7');
    const name = page.locator('.modal-name');
    await expect(name).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.modal-breadcrumb').first()).toBeVisible({ timeout: 20_000 });   // the app has taken over the server's first lines
    const pic = await page.locator('.modal-preview').boundingBox();
    const words = await name.boundingBox();
    expect(pic && pic.height).toBeLessThanOrEqual(height);
    expect(words && pic && words.x).toBeGreaterThan((pic?.x || 0) + (pic?.width || 0));
    expect(words && words.y + words.height).toBeLessThan(height - 127);   // the tab bar and the Buy bar
    await page.close();
  });
}

test.describe('phone upright', () => {
  // The cookie notice stays away from a browser that calls itself headless.
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36' });

  const clear = async (page, button) => {
    const pill = await page.locator('.cookie-pill').boundingBox();
    const b = await button.boundingBox();
    expect(pill && b && b.x + b.width).toBeLessThanOrEqual(pill ? pill.x : 0);
  };

  test('the round cookie button does not lie over Buy or Checkout', async ({ page }) => {
    await page.goto('/item/7');
    // The page's own Buy is on the first screen; the bar comes once it is gone.
    await expect(page.locator('.item-rail-actions-buy')).toBeInViewport({ ratio: 1, timeout: 20_000 });
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
    await expect(page.locator('.item-buy-bar-buy')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.cookie-pill')).toBeVisible({ timeout: 10_000 });
    await clear(page, page.locator('.item-buy-bar-buy'));
    await page.locator('.item-buy-bar-cart').tap();
    await page.goto('/market');
    await expect(page.locator('.cart-tray')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.cookie-pill')).toBeVisible({ timeout: 10_000 });
    await clear(page, page.locator('.cart-tray .btn, .cart-tray button').last());
  });
});
