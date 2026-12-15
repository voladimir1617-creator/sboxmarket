// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 227c: the global keyboard shortcuts off the market and on a
// focused checkbox.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page) {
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
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    return r.fallback();
  });
}
// Nothing focused, as after a click on the page.
const blur = (page) => page.evaluate(() => document.activeElement && document.activeElement.blur());

test.describe('pass227c · keyboard shortcuts and the skip link (real jar, writes stubbed)', () => {
  test('/ on the Database focuses the catalogue search', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    const search = page.getByRole('searchbox', { name: 'Search items in catalogue' });
    await expect(search).toBeVisible({ timeout: 20_000 });
    await blur(page);
    await page.keyboard.press('/');
    await expect(search).toBeFocused();
  });

  test('/ on Help and on a stall focuses the page search', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    const faq = page.getByRole('searchbox', { name: 'Search frequently asked questions' });
    await expect(faq).toBeVisible({ timeout: 20_000 });
    await blur(page);
    await page.keyboard.press('/');
    await expect(faq).toBeFocused();
    await page.goto(`${JAR}/stall/2`);
    const filter = page.getByRole('searchbox', { name: 'Filter stall by item name or category' });
    await expect(filter).toBeVisible({ timeout: 20_000 });
    await blur(page);
    await page.keyboard.press('/');
    await expect(filter).toBeFocused();
  });

  test('? still opens the shortcut list with the Listed only checkbox focused', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    const listed = page.getByRole('checkbox', { name: 'Listed only' });
    await listed.check({ timeout: 20_000 });
    await expect(listed).toBeFocused();
    await page.keyboard.press('Shift+?');
    await expect(page.getByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeVisible();
  });

  test('g then h from a focused checkbox goes to Help', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    const listed = page.getByRole('checkbox', { name: 'Listed only' });
    await listed.check({ timeout: 20_000 });
    await page.keyboard.press('g');
    await page.keyboard.press('h');
    await expect(page).toHaveURL(/\/help$/);
  });
});
