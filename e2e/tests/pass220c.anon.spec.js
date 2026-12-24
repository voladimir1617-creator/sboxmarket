// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 220c: the market search's suggestion list kept a highlighted
// row after it was closed by a click or tap outside, so reopening it showed
// that row picked and Enter opened the item instead of running the search;
// forgetting a recent search moved the highlight onto the next one.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; nothing here writes, and any write is stubbed anyway.
async function useJar(page, { recent } = {}) {
  await page.addInitScript((rs) => {
    try {
      localStorage.setItem('sb_cookie_consent', 'all');
      if (rs) localStorage.setItem('sb_recent_searches', JSON.stringify(rs));
    } catch (_) {}
  }, recent || null);
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    return r.fallback();
  });
}

// A spot outside the search with nothing to press under it (page background).
async function blankSpot(page) {
  const pt = await page.evaluate(() => {
    const list = document.querySelector('.search-suggest')?.getBoundingClientRect();
    for (let y = 70; y < innerHeight - 90; y += 10) {
      for (let x = innerWidth - 3; x > 0; x -= 15) {
        if (list && x >= list.left - 4 && x <= list.right + 4 && y >= list.top - 4 && y <= list.bottom + 4) continue;
        const e = document.elementFromPoint(x, y);
        if (!e || e.closest('a, button, input, select, textarea, label, summary, [role]:not([role="main"]), [tabindex], .search-wrap, .grid-card, header, nav')) continue;
        if (getComputedStyle(e).cursor === 'pointer') continue;
        return { x, y };
      }
    }
    return null;
  });
  expect(pt, 'a blank spot outside the search').not.toBeNull();
  return /** @type {{x:number,y:number}} */ (pt);
}

async function highlightSecondSuggestion(page) {
  await page.goto(`${JAR}/market`);
  const box = page.locator('.search-input');
  await box.click({ timeout: 20_000 });
  await box.fill('hat');
  await expect(page.locator('#search-suggest-listbox [role="option"]').nth(1)).toBeVisible({ timeout: 10_000 });
  await box.press('ArrowDown');
  await box.press('ArrowDown');
  await expect(box).toHaveAttribute('aria-activedescendant', 'search-opt-1');
  return box;
}

test.describe('pass220c · market search suggestions keep no stale highlight (real jar)', () => {
  test('desktop: closed by a click outside, the reopened list has no row picked and Enter searches', async ({ page }) => {
    await useJar(page);
    const box = await highlightSecondSuggestion(page);
    const pt = await blankSpot(page);
    await page.mouse.click(pt.x, pt.y);
    await expect(page.locator('#search-suggest-listbox')).toHaveCount(0);
    await box.click();
    await expect(page.locator('#search-suggest-listbox')).toBeVisible();
    await expect(page.locator('#search-suggest-listbox [aria-selected="true"]')).toHaveCount(0);
    await expect(box).not.toHaveAttribute('aria-activedescendant', /./);
    await box.press('Enter');
    await page.waitForTimeout(400);
    // Enter ran the typed search; it did not open the row picked before.
    expect(new URL(page.url()).pathname).toBe('/market');
  });

  test('desktop: forgetting a recent search keeps the highlight on the one picked', async ({ page }) => {
    await useJar(page, { recent: ['wizard', 'boots', 'bandana'] });
    await page.goto(`${JAR}/market`);
    const box = page.locator('.search-input');
    await box.click({ timeout: 20_000 });
    const list = page.locator('#search-recent-listbox');
    await expect(list).toBeVisible();
    await box.press('ArrowDown');
    await box.press('ArrowDown');
    await expect(list.locator('[aria-selected="true"]')).toHaveAttribute('aria-label', 'boots');
    await page.getByRole('button', { name: 'Forget "wizard"' }).click();
    await expect(list.locator('[role="option"]')).toHaveCount(2);
    // Still "boots", not "bandana" sliding up into its place.
    await expect(list.locator('[aria-selected="true"]')).toHaveAttribute('aria-label', 'boots');
    await expect(box).toHaveAttribute('aria-activedescendant', 'search-recent-opt-0');
  });
});

test.describe('pass220c · phone (390px)', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('phone: closed by a tap outside, the reopened list has no row picked', async ({ page }) => {
    await useJar(page);
    const box = await highlightSecondSuggestion(page);
    const pt = await blankSpot(page);
    await page.touchscreen.tap(pt.x, pt.y);
    await expect(page.locator('#search-suggest-listbox')).toHaveCount(0);
    await box.tap();
    await expect(page.locator('#search-suggest-listbox')).toBeVisible();
    await expect(page.locator('#search-suggest-listbox [aria-selected="true"]')).toHaveCount(0);
    await box.press('Enter');
    await page.waitForTimeout(400);
    expect(new URL(page.url()).pathname).toBe('/market');
  });
});
