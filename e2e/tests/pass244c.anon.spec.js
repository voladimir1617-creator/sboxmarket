// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 244 (C): My Stall Analytics tab -- a failed read that stuck
// after leaving the tab or a reload, and Alt/Ctrl+arrow on its tab bar.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const boom = () => json({ code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' }, 500);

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
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

// The first analytics read fails; later ones reach the real jar.
function failFirstAnalytics() {
  const seen = { n: 0 };
  const read = (p) => {
    if (p !== '/api/listings/my-stall/analytics') return null;
    seen.n += 1;
    return seen.n === 1 ? boom() : null;
  };
  return { seen, read };
}

test.describe('pass244c · My Stall Analytics (real jar, writes stubbed)', () => {
  test('a failed Analytics read is tried again after leaving the tab and coming back', async ({ page }) => {
    const { seen, read } = failFirstAnalytics();
    await useJar(page, { read });
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall/analytics`);
    await expect(page.getByRole('heading', { name: /Could not load your listing analytics/ })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('tab', { name: /^Active/ }).click();
    await page.getByRole('tab', { name: /^Analytics/ }).click();
    await expect(page.getByRole('table', { name: 'Per-listing analytics' })).toBeVisible({ timeout: 8000 });
    await expect(page.getByRole('heading', { name: /Could not load your listing analytics/ })).toHaveCount(0);
    expect(seen.n).toBe(2);
  });

  test('turning on Away Mode while Analytics had failed re-reads the analytics', async ({ page }) => {
    const { seen, read } = failFirstAnalytics();
    await useJar(page, { read });
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall/analytics`);
    await expect(page.getByRole('heading', { name: /Could not load your listing analytics/ })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('switch', { name: /Away mode/ }).click();
    await expect(page.getByRole('table', { name: 'Per-listing analytics' })).toBeVisible({ timeout: 8000 });
    expect(seen.n).toBe(2);
  });

  test('Alt+Left and Ctrl+Home on the Analytics tab are left to the browser', async ({ page }) => {
    await useJar(page);
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall/analytics`);
    const tab = page.getByRole('tab', { name: /^Analytics/ });
    await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
    await page.evaluate(() => {
      window.__prevented = [];
      window.addEventListener('keydown', (e) => { window.__prevented.push(e.defaultPrevented); });
    });
    await tab.focus();
    await page.keyboard.press('Alt+ArrowLeft');
    await page.keyboard.press('Control+Home');
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(/\/me\/stall\/analytics$/);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab', { name: /^Sold/ })).toHaveAttribute('aria-selected', 'false');
    expect(await page.evaluate(() => window.__prevented.filter(Boolean).length)).toBe(0);
  });
});
