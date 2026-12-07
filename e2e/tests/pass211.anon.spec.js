// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 211.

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


// Defect pass 211 (long-text handling on the public stall page).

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
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

test.describe('pass211 · stall long seller name (real jar, writes stubbed)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('Contact drawer title wraps a long unbroken seller name on a phone', async ({ page }) => {
    const LONG = 'Xx' + 'W'.repeat(40) + 'xX';
    await useJar(page, {
      // The seller's own stall read, with a long Steam display name.
      read: async (p, req, r) => {
        if (p !== '/api/listings/stall/2') return null;
        const res = await r.fetch();
        const body = await res.json();
        body.seller.displayName = LONG;
        return json(body);
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    const contact = page.getByRole('button', { name: /^.?\s*Contact$/ });
    await contact.click({ timeout: 20_000 });
    const drawer = page.getByRole('dialog', { name: `Contact @${LONG}` });
    await expect(drawer).toBeVisible();
    const title = page.locator('#contact-seller-drawer-title');
    await title.scrollIntoViewIfNeeded();
    // The whole name is inside the drawer, not cut off at its right edge.
    const fits = await title.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
    expect(fits).toBe(true);
  });
});
