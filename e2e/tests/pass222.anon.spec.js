// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 222: the front page after a failed first read, and the
// market's `v` shortcut at phone width.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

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

test.describe('pass222 · front page after a failed first read (real jar, writes stubbed)', () => {
  test('Retry brings back the Live listings count along with the cards', async ({ page }) => {
    let down = true;
    await useJar(page, { read: (p) => (down && p === '/api/listings' ? json({ error: 'down' }, 503) : null) });
    await page.goto(`${JAR}/`);
    const retry = page.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.csfloat-home-metric-num').first()).toHaveText('—');
    down = false;
    await retry.click();
    await expect(page.locator('.csfloat-home-preview .grid-card').first()).toBeVisible();
    // The count is read again too, instead of a dash beside a row of cards.
    await expect(page.locator('.csfloat-home-metric-num').first()).toHaveText(/^\d[\d,]*$/);
    await expect(page.locator('.csfloat-home-preview-tail')).toContainText(/View all \d[\d,]* listings/);
  });

  test('Retry on a market that turns out empty shows the empty state, not a blank page', async ({ page }) => {
    let down = true;
    await useJar(page, {
      read: (p, req) => {
        if (p !== '/api/listings') return null;
        if (down) return json({ error: 'down' }, 503);
        return new URL(req.url()).searchParams.get('limit') === '8' ? json({ items: [], total: 0, limit: 8, offset: 0 }) : json([]);
      },
    });
    await page.goto(`${JAR}/`);
    const retry = page.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible({ timeout: 20_000 });
    down = false;
    await retry.click();
    await expect(page.getByTestId('home-market-empty')).toHaveText('Be the first to sell on SkinBox');
    await expect(page.locator('.csfloat-home-metric-num').first()).toHaveText('Free');
  });
});

test.describe('pass222 · market view shortcut at phone width (real jar)', () => {
  test('`v` on a narrow window leaves the remembered grid view alone', async ({ page }) => {
    await useJar(page);
    await page.setViewportSize({ width: 700, height: 900 });
    await page.goto(`${JAR}/market`);
    await expect(page.locator('.listing-grid .grid-card').first()).toBeVisible({ timeout: 20_000 });
    await page.locator('body').click({ position: { x: 5, y: 300 } });
    await page.keyboard.press('v');
    await page.waitForTimeout(300);
    // Nothing changed on screen, so nothing is remembered: a wider window
    // still shows the grid the shopper last chose.
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.listing-grid .grid-card').first()).toBeVisible();
    await expect(page.locator('.listing-table')).toHaveCount(0);
  });
});
