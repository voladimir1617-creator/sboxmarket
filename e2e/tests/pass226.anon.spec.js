// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 226: a status probe that never answers, and the 404 page's
// recovery heading name.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null } = {}) {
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
    if (req.method() !== 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    const body = await read(u.pathname, req, r);
    if (body === 'hang') return; // never answered
    return body ? r.fulfill(body) : r.fallback();
  });
}

test.describe('pass226 · status page with a probe that never answers (real jar)', () => {
  test('the other rows and the overall result still show, and the silent probe reads DOWN', async ({ page }) => {
    await page.clock.install();
    await useJar(page, { read: (p) => (p === '/api/listings/ending-soon' ? 'hang' : null) });
    await page.goto(`${JAR}/status.html`);
    // Let the answering probes land, then let the silent one run out of time.
    await page.waitForTimeout(1500);
    await page.clock.runFor(11_000);
    const rows = page.locator('.status-row');
    await expect(rows).toHaveCount(7, { timeout: 8000 });
    const auctions = rows.filter({ has: page.getByRole('heading', { level: 3, name: 'Auctions' }) });
    await expect(auctions).toContainText('DOWN');
    await expect(auctions).toContainText(/no answer in 10 seconds/i);
    await expect(rows.filter({ has: page.getByRole('heading', { level: 3, name: 'API' }) })).toContainText('OPERATIONAL');
    await expect(page.locator('#headline')).toContainText('Partial outage');
  });
});

test.describe('pass226 · 404 page recovery rail (real jar)', () => {
  test('the "Try one of these instead" heading is named without its decorative icon', async ({ page }) => {
    await page.addInitScript(() => {
      try {
        localStorage.setItem('sb_recently_viewed', JSON.stringify([1, 2, 3, 4].map((id) => ({ id, name: 'Item ' + id, viewedAt: Date.now() - id }))));
      } catch (_) {}
    });
    await useJar(page);
    await page.goto(`${JAR}/no-such-page/here`);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible({ timeout: 20_000 });
    await expect(main.getByRole('heading', { level: 2, name: 'Try one of these instead', exact: true })).toBeVisible({ timeout: 10_000 });
    // Still drawn with its icon.
    await expect(main.getByRole('heading', { level: 2, name: 'Try one of these instead', exact: true }).locator('svg')).toBeVisible();
  });
});
