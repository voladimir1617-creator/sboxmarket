// @ts-check
const { test, expect } = require('@playwright/test');

// A phone's screen ends under the item picture: the price and Buy were both
// below it, and the Buy bar only came once the button had scrolled off the top.
test.use({ viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true });

test('the Buy bar is there on arrival and steps aside for the Buy button', async ({ page }) => {
  await page.goto('/item/12');
  const bar = page.locator('.item-buy-bar');
  const buy = page.locator('.item-rail-actions-buy');
  await expect(buy).toBeAttached({ timeout: 15_000 });
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('$');

  // The page's own button in the middle of the screen: one Buy, not two.
  await buy.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await expect(bar).toHaveCount(0);

  // Past it, by a jump too.
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
  await expect(bar).toBeVisible();
});

test('tab bar labels keep clear of each other with text at 200%', async ({ page }) => {
  await page.goto('/market');
  const nav = page.locator('.csfloat-mobile-nav');
  await expect(nav).toBeVisible({ timeout: 15_000 });
  const gaps = await nav.evaluate((el) => {
    for (const l of el.querySelectorAll('.csfloat-mobile-nav-link')) l.style.fontSize = '22px';
    const boxes = [...el.querySelectorAll('.csfloat-mobile-nav-link')].map((l) => {
      const text = [...l.childNodes].filter((n) => n.textContent.trim() === l.getAttribute('aria-label')).pop();
      const range = document.createRange();
      range.selectNodeContents(text);
      const r = range.getBoundingClientRect(), box = l.getBoundingClientRect();
      const clips = text.nodeType === 1 && getComputedStyle(text).overflow === 'hidden';
      return clips ? { left: Math.max(r.left, box.left), right: Math.min(r.right, box.right) } : r;
    });
    return [...boxes.slice(1).map((b, i) => b.left - boxes[i].right), window.innerWidth - boxes[4].right];
  });
  for (const g of gaps) expect(g).toBeGreaterThanOrEqual(3);
});
