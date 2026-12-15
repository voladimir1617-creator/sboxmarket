// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 222b: Back to an item page opened on a seller's listing
// (?listing=) from an item in its "Similar offers" rail jumped to that
// listing row again instead of the rail the shopper had left from.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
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
    const body = await read(u.pathname, req, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const scrollTop = (page) => page.evaluate(() => Math.round(Math.max(window.scrollY || 0, document.querySelector('.layout')?.scrollTop || 0)));

test.describe('pass222b · market cards and item pages (real jar, writes stubbed)', () => {
  test('Back to an item opened on a listing returns to the Similar offers rail, not the listing row', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/item/7?listing=14`);
    const card = page.getByTestId('similar-offers').locator('a.similar-card').first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    // Let the late rails settle, then go down to the Similar offers rail.
    await page.waitForTimeout(1500);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const left = await scrollTop(page);
    expect(left).toBeGreaterThan(1500);
    const href = await card.getAttribute('href');
    await card.click();
    await expect(page).toHaveURL(new RegExp(href.replace('?', '\\?') + '$'));
    await expect(page.locator('h1.modal-name')).toBeVisible({ timeout: 20_000 });
    await page.goBack();
    await expect(page.getByTestId('similar-offers')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('h1.modal-name')).toHaveText('Lunar Jacket 2026');
    await page.waitForTimeout(1200);
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(left - 40);
    // Late rails can grow the page a little; the rail being on screen is what counts.
    // The rail the shopper left from is on screen again.
    await expect(card).toBeInViewport();
  });
});
