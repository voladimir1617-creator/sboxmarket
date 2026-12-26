// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 242b: the standalone status page (status.html).
// - Every probe failing still read "Partial outage".
// - A viewer whose own device was offline saw every service DOWN and an
//   outage headline, and the page waited up to 30s after reconnecting.
// - At 320px the probe rows stuck out past the page's right edge.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const PROBES = ['/api/health', '/api/ready', '/api/listings/stats', '/api/items', '/api/listings/ending-soon',
  '/api/health/cookie-aware', '/api/items/price-refresh-status'];

// Real jar for reads; `probe` may answer or abort a status probe; nothing here writes.
async function useJar(page, { probe = () => null } = {}) {
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    const out = PROBES.includes(u.pathname) ? await probe(u.pathname) : null;
    if (out === 'abort') return r.abort('internetdisconnected');
    return out ? r.fulfill(out) : r.fallback();
  });
}

test.describe('pass242b · status page', () => {
  test('every probe failing reads "Major outage", one failing still reads "Partial outage"', async ({ page }) => {
    let failing = PROBES;
    await useJar(page, { probe: (p) => (failing.includes(p) ? json({ status: 'DOWN' }, 503) : null) });
    await page.goto(`${JAR}/status.html`);
    const headline = page.locator('#headline');
    await expect(page.locator('.status-row-badge')).toHaveText(Array(7).fill('DOWN'), { timeout: 15_000 });
    await expect(headline).toHaveText('Major outage');
    failing = ['/api/listings/ending-soon'];
    await page.reload();
    await expect(page.locator('.status-row-badge', { hasText: 'DOWN' })).toHaveCount(1, { timeout: 15_000 });
    await expect(headline).toHaveText('Partial outage');
  });

  test('an offline device is told so, not shown an outage, and re-checks on reconnect', async ({ page }) => {
    await page.addInitScript(() => {
      // @ts-ignore
      window.__online = false;
      // @ts-ignore
      Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => window.__online });
    });
    let online = false;
    await useJar(page, { probe: () => (online ? null : 'abort') });
    await page.goto(`${JAR}/status.html`);
    const headline = page.locator('#headline');
    await expect(headline).toHaveText(/offline/i, { timeout: 15_000 });
    await expect(page.locator('#sub')).toContainText(/no network connection/);
    await expect(page.locator('.status-row-badge', { hasText: 'DOWN' })).toHaveCount(0);
    await expect(page.locator('.status-row-sub').first()).toContainText('your device is offline');
    // Reconnect: the page checks again straight away, not on the next 30s tick.
    online = true;
    // @ts-ignore
    await page.evaluate(() => { window.__online = true; dispatchEvent(new Event('online')); });
    await expect(headline).toHaveText('All systems operational', { timeout: 8000 });
  });

  test('at 320px the probe rows stay inside the page, lined up with the summary card', async ({ page }) => {
    await useJar(page);
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(`${JAR}/status.html`);
    await expect(page.locator('.status-row')).toHaveCount(7, { timeout: 15_000 });
    const edges = await page.evaluate(() => ({
      hero: document.getElementById('hero').getBoundingClientRect().right,
      rows: [...document.querySelectorAll('.status-row')].map((r) => r.getBoundingClientRect().right),
    }));
    for (const right of edges.rows) expect(right).toBeLessThanOrEqual(edges.hero + 1);
    // The row's own words are still all there.
    await expect(page.locator('.status-row-sub').last()).toContainText(/(Prices checked|Lowest prices, checked every minute).* · answered in \d+ ms/);
  });
});
