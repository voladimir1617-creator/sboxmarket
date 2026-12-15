// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 229c: the item page price chart drew its high/low price labels
// where the line runs through them.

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

// A zigzag at the left edge: the line passes the left gutter at both the
// high and the low, where the price labels sit.
const DAY = 86_400_000;
const zigzag = (volume) => Array.from({ length: 30 }, (_, i) => {
  const at = Date.now() - (29 - i) * DAY;
  const price = i < 5 ? (i % 2 ? 200 : 100) : 150 + 10 * Math.sin(i);
  return { id: 9000 + i, price, volume: volume ? (i % 3) + 1 : 0, recordedAt: at,
    dayLabel: new Date(at).toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' }) };
});
// Price labels (start with the currency sign) the plotted line passes through.
const crossedLabels = (page) => page.locator('.chart-wrap svg.chart').evaluate((svg) => {
  const pts = svg.querySelector('polyline').getAttribute('points').trim().split(/\s+/).map((p) => p.split(',').map(Number));
  const yAt = (x) => {
    for (let i = 1; i < pts.length; i++) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      if (x >= x0 && x <= x1) return y0 + (y1 - y0) * ((x - x0) / (x1 - x0 || 1));
    }
    return null;
  };
  const hit = [];
  for (const t of svg.querySelectorAll('text.axis-tick')) {
    // Skip the sales-count tick and the date ticks.
    if (/trade|[A-Za-z]{3} \d/.test(t.textContent)) continue;
    const b = t.getBBox();
    for (let x = b.x; x <= b.x + b.width; x += 0.5) {
      const y = yAt(x);
      if (y != null && y >= b.y && y <= b.y + b.height) { hit.push(t.textContent); break; }
    }
  }
  return hit;
});

test.describe('pass229c · item price chart high/low labels (real jar, history stubbed)', () => {
  for (const volume of [true, false]) {
    test(`the line never runs through the high and low price labels (${volume ? 'with' : 'without'} sales bars)`, async ({ page }) => {
      await useJar(page, { read: (p) => (p === '/api/items/38/history' ? json(zigzag(volume)) : null) });
      await page.goto(`${JAR}/item/38`);
      const chart = page.locator('.chart-wrap svg.chart');
      await chart.scrollIntoViewIfNeeded({ timeout: 20_000 });
      await expect(chart.locator('text.axis-tick', { hasText: /200/ })).toHaveCount(1);
      await expect(chart.locator('text.axis-tick', { hasText: /100/ })).toHaveCount(1);
      expect(await crossedLabels(page)).toEqual([]);
    });
  }
});
