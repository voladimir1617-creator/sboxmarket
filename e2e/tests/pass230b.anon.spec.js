// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 230b: the keyboard shortcuts as the panel and the Help page list
// them. Escape on the home page threw the user to the Market, "g m" on the
// Market left the panel up, and Help said "/" always focuses the market search.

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

test.describe('pass230b · keyboard shortcuts (real jar, writes stubbed)', () => {
  test('Escape on the home page with nothing open stays on the home page', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/`);
    await expect(page.locator('.csfloat-home-hero')).toBeVisible({ timeout: 20_000 });
    // The first Escape closes the shortcuts panel alone.
    await page.keyboard.press('?');
    const panel = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    // A second one, with nothing open, leaves the page where it is.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    expect(new URL(page.url()).pathname).toBe('/');
    await expect(page.locator('.csfloat-home-hero')).toBeVisible();
  });

  test('"g m" on the Market with the shortcuts panel open closes the panel', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    await expect(page.locator('.search-input')).toBeVisible({ timeout: 20_000 });
    await page.keyboard.press('?');
    const panel = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    await expect(panel).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('m');
    await expect(panel).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe('/market');
  });

  test('Help lists "/" as the page\'s own search, which is what it focuses there', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    const row = page.locator('.help-shortcut-row').filter({ has: page.locator('kbd', { hasText: /^\/$/ }) });
    await expect(row).toHaveCount(1, { timeout: 20_000 });
    await page.keyboard.press('/');
    // On Help, "/" goes to the FAQ search, not the market's.
    await expect(page.getByRole('searchbox', { name: 'Search frequently asked questions' })).toBeFocused();
    await expect(row).not.toContainText('Focus the marketplace search box');
    await expect(row).toContainText('search box on the page');
  });
});
