// Phones: fields that don't make iOS zoom, thumb-sized buttons, dialog buttons
// in reach on a short screen, and bars that step aside for the keyboard.
const { test, expect } = require('@playwright/test');

test.describe('phone comfort', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  for (const path of ['/market', '/db', '/help', '/stall/2']) {
    test(`fields are 16px and buttons 44px tall on ${path}`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator('.btn, .grid-star').first()).toBeAttached({ timeout: 20_000 });
      const bad = await page.evaluate(() => {
        const out = [];
        const shown = (el) => el.checkVisibility() && el.getBoundingClientRect().width > 2;
        const field = 'input:not([type="checkbox"], [type="radio"], [type="range"], [type="hidden"]), select, textarea';
        for (const el of document.querySelectorAll(field)) {
          if (shown(el) && parseFloat(getComputedStyle(el).fontSize) < 16) out.push('field ' + (el.ariaLabel || el.className));
        }
        for (const el of document.querySelectorAll('.btn, .nav-icon-btn, .grid-star, .grid-cart-btn')) {
          if (el.closest('.cookie-banner')) continue;
          if (shown(el) && el.getBoundingClientRect().height < 43.5) out.push('button ' + el.className);
        }
        return out;
      });
      expect(bad).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    });
  }

  test('typing on a short screen hides the tab bar, and it comes back', async ({ page }) => {
    await page.goto('/market');
    const search = page.locator('.search-input').first();
    await expect(search).toBeVisible({ timeout: 20_000 });
    const bar = page.locator('.csfloat-mobile-nav');
    await expect(bar).toBeVisible();
    await page.setViewportSize({ width: 390, height: 460 });
    await expect(bar).toBeVisible();
    await search.focus();
    await expect(bar).toBeHidden();
    await search.blur();
    await expect(bar).toBeVisible();
  });
});
