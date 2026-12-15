// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 225: Profile > Personal Info email categories.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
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
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const boom = () => json({ code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' }, 500);

test.describe('pass225 · email categories after a failed save (real jar, writes stubbed)', () => {
  test('a box ticked while the first save is out is named when that save fails and both are put back', async ({ page }) => {
    await useJar(page, {
      read: (p) => (p === '/api/profile/email-mutes'
        ? json({ available: ['AUCTIONS', 'FOLLOWS', 'MATCHES', 'TRADES', 'WATCHLIST'], muted: [] }) : null),
      write: async (p) => { if (p === '/api/profile/email-mutes') { await later(1200); return boom(); } return json({ ok: true }); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const group = page.getByRole('group', { name: 'Email categories' });
    const trades = group.getByRole('checkbox', { name: 'Trade activity' });
    const watch = group.getByRole('checkbox', { name: 'Watchlist alerts' });
    await trades.click({ timeout: 20_000 });
    await page.waitForTimeout(150);
    await watch.click();
    await expect(watch).not.toBeChecked();
    const toast = page.locator('.sale-toast').first();
    await expect(toast).toContainText(/Something went wrong/, { timeout: 8000 });
    await expect(toast).toContainText(/Trade activity/);
    await expect(toast).toContainText(/Watchlist alerts/);
    await expect(trades).toBeChecked();
    await expect(watch).toBeChecked();
  });
});
