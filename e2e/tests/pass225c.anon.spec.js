// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 225c: a seller whose Steam name is blank (U+3164) got a stall
// headed "ㅤ's Stall" and a toast "Following @ㅤ"; a stall that failed to load
// kept the tab title "Seller Stall"; a second Share click had its "Copied" cut
// short by the first click's timer.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const BLANK = 'ㅤ';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null } = {}) {
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      // App routes (no file extension) are the SPA shell.
      const file = /\.[a-z0-9]+$/i.test(u.pathname) ? u.pathname : '/index.html';
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + file + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true, following: true }));
    const body = await read(u.pathname, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
// In-app navigation, as a bell row does.
const go = (page, path) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate', { state: {} })); }, path);
// The bell's "(N) " unread prefix may sit in front of any title.
const titled = (base) => new RegExp('^(\\(\\d+\\+?\\)\\s+)?' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');
// AtlasTrades' stall as the jar has it, under a blank Steam name.
const blankNamed = async (p, r) => {
  if (p !== '/api/listings/stall/2') return null;
  const res = await r.fetch();
  const body = await res.json();
  body.seller.displayName = BLANK;
  return json(body);
};

test.describe('pass225c · stall names, titles and Share (real jar, writes stubbed)', () => {
  test('a seller with a blank Steam name: the stall is not headed or titled with the blank', async ({ page }) => {
    await useJar(page, { read: blankNamed });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/5`);
    await expect(page.getByRole('heading', { name: "EmberWolf's Stall" })).toBeVisible({ timeout: 20_000 });
    await go(page, '/stall/2');
    await expect(page.getByRole('heading', { name: 'Player', exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('heading', { name: 'Stall', exact: true })).toBeVisible();
    await expect(page).toHaveTitle(titled('Seller Stall · SkinBox'));
  });

  test('following a seller with a blank Steam name: the toast says "this seller", not "@"', async ({ page }) => {
    await useJar(page, { read: blankNamed });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /^\+\s*Follow/ }).click({ timeout: 20_000 });
    await expect(page.locator('.sale-toast').first()).toHaveText(/Following this seller — you'll be notified of new listings\./, { timeout: 8000 });
  });

  test('a stall that fails to load says so in the tab title', async ({ page }) => {
    await useJar(page, {
      read: (p) => (p === '/api/listings/stall/2' ? json({ code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' }, 500) : null),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/5`);
    await expect(page.getByRole('heading', { name: "EmberWolf's Stall" })).toBeVisible({ timeout: 20_000 });
    await go(page, '/stall/2');
    await expect(page.getByRole('heading', { name: "Couldn't load this stall" })).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveTitle(titled("Couldn't load stall · SkinBox"));
  });

  test('Share clicked again while it shows Copied keeps Copied for the second copy', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} }, configurable: true });
      try { delete Navigator.prototype.share; } catch (_) {}
    });
    await useJar(page);
    await page.goto(`${JAR}/stall/2`);
    const share = page.locator('.stall-share-btn', { hasText: /Share stall|Copied/ });
    await share.click({ timeout: 20_000 });
    await expect(share).toHaveText(/Copied/);
    await page.waitForTimeout(1200);
    await share.click();
    // 2.1s after the first copy, 0.9s after the second: still Copied.
    await page.waitForTimeout(900);
    await expect(share).toHaveText(/Copied/, { timeout: 100 });
    await expect(share).toHaveText(/Share stall/, { timeout: 3000 });
  });
});
