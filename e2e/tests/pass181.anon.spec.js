// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 181.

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

// Pass 181: sign-in in another tab reaches tabs left open.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed so no server data changes.
async function jarContext(browser) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  await context.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await context.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({}));
    return r.fallback();
  });
  const page = await context.newPage();
  return { context, page };
}

// Wait until a tab has no API request in flight for a second: a request
// still out on the old session cookie can answer with a cookie that
// overwrites the sign-in made next. (The page keeps a socket open, so
// 'networkidle' never comes.)
async function settle(page) {
  let inflight = 0, last = Date.now();
  const on = (d) => (req) => { if (req.url().includes('/api/')) { inflight += d; last = Date.now(); } };
  const start = on(1), end = on(-1);
  page.on('request', start); page.on('requestfinished', end); page.on('requestfailed', end);
  await expect.poll(() => inflight <= 0 && Date.now() - last > 1000, { timeout: 15_000 }).toBe(true);
  page.off('request', start); page.off('requestfinished', end); page.off('requestfailed', end);
}

test.describe('pass181 · sign-in in another tab (real jar, writes stubbed)', () => {
  test('a guest tab left open on /notifications shows the user menu after a sign-in in another tab', async ({ browser }) => {
    const { context, page: a } = await jarContext(browser);
    await a.goto(`${JAR}/notifications`);
    await expect(a.getByRole('heading', { name: /^Sign in required$/ })).toBeVisible({ timeout: 20_000 });
    await expect(a.locator('[aria-label^="User menu"]')).toHaveCount(0);

    // Another tab signs in (the dev login sets the shared session cookie) and loads a page.
    await settle(a);
    const b = await context.newPage();
    await expect(async () => {
      await b.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
      expect((await (await b.request.get(`${JAR}/api/auth/steam/me`)).json()).id).toBe(3);
    }).toPass({ timeout: 15_000 });
    await b.goto(`${JAR}/market`);
    await expect(b.locator('[aria-label^="User menu"]')).toBeVisible({ timeout: 20_000 });

    // Nothing is done in tab A: it must pick up the session on its own.
    await expect(a.locator('[aria-label^="User menu"]')).toBeVisible({ timeout: 5000 });
    await expect(a.getByRole('heading', { name: /^Sign in required$/ })).toHaveCount(0);
    await context.close();
  });

  test('a tab left open as one account follows a sign-in as another account in another tab', async ({ browser }) => {
    const { context, page: a } = await jarContext(browser);
    await a.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    const me3 = await (await a.request.get(`${JAR}/api/auth/steam/me`)).json();
    await a.goto(`${JAR}/notifications`);
    const menuA = a.locator('[aria-label^="User menu"]');
    await expect(menuA).toHaveAttribute('aria-label', new RegExp(`@${me3.displayName}`), { timeout: 20_000 });

    // Let tab A finish loading: a request still in flight on the old
    // session cookie can answer with a fresh cookie over the new sign-in.
    await settle(a);
    const b = await context.newPage();
    let me4 = null;
    await expect(async () => {
      await b.request.get(`${JAR}/api/auth/steam/dev-login?userId=4&next=/`);
      me4 = await (await b.request.get(`${JAR}/api/auth/steam/me`)).json();
      expect(me4.id).toBe(4);
    }).toPass({ timeout: 15_000 });
    await b.goto(`${JAR}/market`);
    await expect(b.locator('[aria-label^="User menu"]')).toHaveAttribute('aria-label', new RegExp(`@${me4.displayName}`), { timeout: 20_000 });

    // Tab A must stop showing (and acting as) the old account.
    await expect(a.locator('[aria-label^="User menu"]')).toHaveAttribute('aria-label', new RegExp(`@${me4.displayName}`), { timeout: 8000 });
    await context.close();
  });
});
