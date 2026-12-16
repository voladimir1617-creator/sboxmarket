// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 248b: the standalone status page (status.html).
// - A re-check that finished first (the one on reconnecting) was drawn over by
//   an older check still waiting on a slow probe: the page went back to an
//   outage that the newer check had already cleared.
// - A probe never sent because the device was offline still showed a
//   response time ("not checked: your device is offline · /api/health · 2ms").
// - At 320px a "·" wrapped to the start of a line, and endpoints broke in the
//   middle of a word ("/api/listings/s" "tats").

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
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
const row = (page, name) => page.locator('.status-row').filter({ has: page.getByRole('heading', { level: 3, name, exact: true }) });

test.describe('pass248b · status page', () => {
  test('an older check that finishes late does not draw its outage over a newer result', async ({ page }) => {
    let calls = 0;
    let firstDone = false;
    await useJar(page, {
      probe: async (p) => {
        if (p !== '/api/health') return null;
        // The first check's API probe is slow and fails; the re-check's answers at once.
        if (++calls > 1) return null;
        await later(2500);
        firstDone = true;
        return json({ status: 'DOWN' }, 503);
      },
    });
    await page.goto(`${JAR}/status.html`);
    await expect.poll(() => calls).toBe(1);
    await page.evaluate(() => dispatchEvent(new Event('online')));
    const headline = page.locator('#headline');
    await expect(headline).toHaveText('All systems operational', { timeout: 10_000 });
    await expect.poll(() => firstDone, { timeout: 10_000 }).toBe(true);
    await page.waitForTimeout(500);
    await expect(headline).toHaveText('All systems operational');
    await expect(page.locator('.status-row-badge', { hasText: 'DOWN' })).toHaveCount(0);
  });

  test('a probe not sent because the device is offline shows no response time', async ({ page }) => {
    await page.addInitScript(() => {
      // @ts-ignore
      window.__online = false;
      // @ts-ignore
      Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => window.__online });
    });
    let online = false;
    await useJar(page, { probe: () => (online ? null : 'abort') });
    await page.goto(`${JAR}/status.html`);
    const sub = row(page, 'API').locator('.status-row-sub');
    await expect(sub).toContainText('your device is offline', { timeout: 15_000 });
    await expect(sub).toContainText('/api/health');
    await expect(sub).not.toContainText(/\d\s*ms/);
    // Checked again on reconnecting, the row shows its time once more.
    online = true;
    // @ts-ignore
    await page.evaluate(() => { window.__online = true; dispatchEvent(new Event('online')); });
    await expect(sub).toContainText(/Core REST API.*\/api\/health.*\d+ms/, { timeout: 8000 });
  });

  test('at 320px no line of a row starts with "·" and endpoints break only between parts', async ({ page }) => {
    await useJar(page);
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(`${JAR}/status.html`);
    await expect(page.locator('.status-row')).toHaveCount(7, { timeout: 15_000 });
    await expect(row(page, 'Price refresh').locator('.status-row-sub')).toContainText(/data is \d+s old/);
    const bad = await page.evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll('.status-row-sub')) {
        // Every character with the top of the line it is drawn on.
        const chars = [];
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          for (let i = 0; i < n.data.length; i++) {
            const r = document.createRange();
            r.setStart(n, i); r.setEnd(n, i + 1);
            const rect = r.getClientRects()[0];
            chars.push({ c: n.data[i], top: rect ? Math.round(rect.top) : null });
          }
        }
        const text = chars.map((x) => x.c).join('');
        const ep = /\/api\/\S+/.exec(text);
        let lastTop = null;
        chars.forEach((x, i) => {
          if (x.top == null || /\s/.test(x.c)) return;
          if (lastTop != null && x.top > lastTop + 2) {
            if (x.c === '·') out.push(text + ' :: line starts with ·');
            // Inside the endpoint a line may only start after "/", "?" or "-".
            if (ep && i > ep.index && i < ep.index + ep[0].length && !/[/?-]/.test(text[i - 1])) {
              out.push(text + ' :: breaks at ' + text.slice(i - 3, i) + '|' + text.slice(i, i + 3));
            }
          }
          lastTop = x.top;
        });
      }
      return out;
    });
    expect(bad).toEqual([]);
  });
});
