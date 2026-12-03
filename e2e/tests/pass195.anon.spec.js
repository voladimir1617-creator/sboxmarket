// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 195.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const slow = (body, ms = 800) => (r) => new Promise((ok) => setTimeout(ok, ms)).then(() => r.fulfill(json(body)));

async function signedIn(page) {
  await page.addInitScript(() => { window.confirm = () => true; });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
async function asAdmin(page) {
  await signedIn(page);
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
}


// Pass 195: on a phone the market category bar scrolls sideways, and a
// category picked by a link or kept across Back (Boots, Accessories) sat
// past its right edge, so the bar showed no selected tab at all.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed so no server data changes.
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
    if (req.method() !== 'GET') return r.fulfill(json({}));
    return r.fallback();
  });
}

test.describe('pass195 · phone category bar (real jar)', () => {
  test('a category opened from a link shows as selected in the bar', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await useJar(page);
    await page.goto(`${JAR}/market?category=Accessories`);
    const bar = page.getByRole('navigation', { name: 'Category filter' });
    const tab = bar.getByRole('button', { name: 'Accessories' });
    await expect(tab).toHaveAttribute('aria-pressed', 'true', { timeout: 20_000 });
    await expect(page.locator('.grid-card-link').first()).toBeVisible({ timeout: 20_000 });
    // It used to sit past the right edge, so no tab looked selected.
    await expect(tab).toBeInViewport({ ratio: 0.9 });
    // Picking All from the filter chip brings the bar back to its start.
    await page.getByRole('button', { name: 'Remove category filter: Accessories' }).click();
    await expect(bar.getByRole('button', { name: 'All' })).toBeInViewport({ ratio: 0.9 });
  });
});
