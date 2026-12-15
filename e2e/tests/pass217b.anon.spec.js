// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 217b: the seller stall for shoppers.

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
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
// Where the stall sits: the page panel scrolls on a desktop, the window on a phone.
const stallTop = () => Math.max(window.scrollY, document.querySelector('.modal-backdrop')?.scrollTop || 0);

test.describe('pass217b · stall listing grid (real jar, writes stubbed)', () => {
  test('Back from a listing puts the stall where it was left', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/stall/2`);
    const grid = page.locator('.listing-grid');
    await expect(grid.locator('a[href^="/item/"]').nth(10)).toBeVisible({ timeout: 20_000 });
    const card = grid.locator('a[href^="/item/"]').last();
    await card.scrollIntoViewIfNeeded();
    const was = await page.evaluate(stallTop);
    expect(was).toBeGreaterThan(200);
    await card.click();
    await expect(page.locator('h1.modal-name')).toBeVisible({ timeout: 20_000 });
    await page.goBack();
    await expect(grid.locator('a[href^="/item/"]').last()).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => page.evaluate(stallTop)).toBeGreaterThan(was - 40);
    await expect(card).toBeInViewport();
  });
});
