// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 237b: the "Skip to main content" link followed its #main href,
// which put "#main" in the address and a history entry of its own, so the
// next Back stayed on the same page; and the signed-out bell's one action was
// a plain button inside a menu, so the arrow keys from the bell never reached it.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page) {
  await page.addInitScript(() => {
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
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
// Open a page in-app (as a nav link does), so Back has somewhere to go.
async function goInApp(page, path) {
  await page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate')); }, path);
}
async function skip(page) {
  const link = page.getByRole('link', { name: 'Skip to main content' });
  await link.focus();
  await link.press('Enter');
}

test.describe('pass237b · skip link and the signed-out bell (real jar, writes stubbed)', () => {
  test('Skip to main content moves focus without a history entry: one Back leaves the page', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/database`);
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20_000 });
    await goInApp(page, '/help');
    await expect(page).toHaveTitle(/Help Center/, { timeout: 10_000 });
    await skip(page);
    await expect(page.locator('#main')).toBeFocused();
    await page.goBack();
    // The database page canonicalises its address to /db.
    await expect(page).toHaveURL(new RegExp(`^${JAR}/(db|database)$`));
    await expect(page).toHaveTitle(/Item Database/);
  });

  test('Skip to main content leaves the address alone (no #main on a filtered market link)', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market?q=hat`);
    await expect(page.locator('main#main')).toBeVisible({ timeout: 20_000 });
    await skip(page);
    await expect(page.locator('#main')).toBeFocused();
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => location.pathname + location.search + location.hash)).toBe('/market?q=hat');
  });

  test('signed out, the arrow keys from the open bell reach Sign in through Steam, and Escape returns to the bell', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    const bell = page.getByRole('button', { name: /^Notifications/ });
    await bell.focus({ timeout: 20_000 });
    await bell.press('Enter');
    const menu = page.getByRole('menu', { name: 'Notifications' });
    await expect(menu).toContainText('Sign in through Steam to see your notifications.');
    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('menuitem', { name: 'Sign in through Steam' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(bell).toBeFocused();
  });
});
