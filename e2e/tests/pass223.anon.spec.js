// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 223: the market's sort picker and the keyboard-shortcuts panel.
//  - `/market?sort=NEWEST` (the listings API reads sort in any case) dropped
//    the sort: the grid showed Price High to Low and the link lost `sort`.
//  - Settings > Reduce motion still animated the grid reorder on a new sort.
//  - `v` pressed with the `?` shortcuts panel open flipped grid/table unseen
//    behind the dialog (and remembered it); `/` closes the panel first.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { write = () => json({ ok: true }) } = {}) {
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(await write(u.pathname, req));
    return r.fallback();
  });
}

test.describe('pass223 · market sort and shortcuts panel (real jar, writes stubbed)', () => {
  test('a link with ?sort=NEWEST opens the market sorted Newest first and keeps the sort', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market?sort=NEWEST`);
    const chip = page.getByRole('button', { name: 'Sort listings' });
    await expect(page.locator('.grid-card').first()).toBeVisible({ timeout: 20_000 });
    await expect(chip).toContainText('Newest first');
    await expect(page).toHaveURL(/[?&]sort=newest(&|$)/);
  });

  test('with Settings > Reduce motion on, a new sort reorders the grid without the animation', async ({ page }) => {
    await useJar(page);
    // Every view-transition animation the page runs is counted.
    await page.addInitScript(() => {
      window.__vt = 0;
      const tick = () => {
        if (document.getAnimations().some((a) => String(a.effect && a.effect.pseudoElement || '').includes('view-transition'))) window.__vt++;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await page.goto(`${JAR}/settings`);
    const rm = page.getByRole('switch', { name: 'Reduce motion' });
    await rm.focus({ timeout: 20_000 });
    await page.keyboard.press('Space');
    await expect(rm).toHaveAttribute('aria-checked', 'true');
    await page.goto(`${JAR}/market`);
    await expect(page.locator('.grid-card').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('html')).toHaveClass(/reduce-motion/);
    await page.getByRole('button', { name: 'Sort listings' }).click();
    await page.getByRole('option', { name: /Newest first/ }).click();
    await expect(page).toHaveURL(/sort=newest/);
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__vt)).toBe(0);
  });

  test('v with the shortcuts panel open closes the panel and shows the flipped view', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    await expect(page.locator('.listing-grid .grid-card').first()).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Sort listings' }).focus();
    await page.keyboard.press('Shift+?');
    const panel = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    await expect(panel).toBeVisible();
    await page.keyboard.press('v');
    // The flip happens in plain sight, not behind the modal panel.
    await expect(panel).toHaveCount(0);
    await expect(page.locator('.listing-table')).toBeVisible();
  });
});
