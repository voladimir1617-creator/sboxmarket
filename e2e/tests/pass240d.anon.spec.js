// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 240d: Back focus from the not-found page.
// - Not-found page: Back from its Back to the market / Help Center buttons or a
//   "Try one of these instead" item put focus on <body>.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { viewed = null } = {}) {
  await page.addInitScript((v) => {
    try {
      localStorage.setItem('sb_cookie_consent', 'all');
      if (v) localStorage.setItem('sb_recently_viewed', JSON.stringify(v));
    } catch (_) {}
  }, viewed);
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    return r.fallback();
  });
}
const notFound = (page) => page.locator('#main');

test.describe('pass240d · Back focus from the not-found page (real jar, writes stubbed)', () => {
  test('Not-found page: Back from Back to the market and from Help Center lands on that button', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/nope`);
    const market = notFound(page).getByRole('link', { name: 'Back to the market', exact: true });
    await market.click({ timeout: 20_000 });
    await expect(page.getByText(/\d+ items? found/)).toBeVisible({ timeout: 15_000 });
    await page.goBack();
    await expect(market).toBeFocused();
    const help = notFound(page).getByRole('link', { name: 'Help Center', exact: true });
    await help.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/help$/);
    await page.goBack();
    await expect(help).toBeFocused();
  });

  test('Not-found page: Back from a "Try one of these instead" item lands on that item', async ({ page }) => {
    await useJar(page, { viewed: [{ id: 1, name: 'One', viewedAt: Date.now() }, { id: 2, name: 'Two', viewedAt: Date.now() }] });
    await page.goto(`${JAR}/item/abc`);
    const pill = notFound(page).locator('a[href="/item/2"]');
    await pill.click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/item\/2$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/item\/abc$/);
    await expect(pill).toBeFocused();
  });
});
