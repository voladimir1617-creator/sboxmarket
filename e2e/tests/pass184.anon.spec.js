// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 184.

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

// Pass 184: a slow, older notifications read no longer overwrites a newer
// one (a deleted row came back); "Just now" on the Notifications and Support
// pages moves on while the page stays open.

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

// Two frames: long enough for React to commit a response that has landed.
const settle = (page) => page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))));

test.describe('pass184 · Notifications page read order (real jar, notifications stubbed)', () => {
  test('a slow earlier reload does not bring back a notification just deleted', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
    const t = Date.now() - 5 * 60_000;
    let rows = [
      { id: 901, kind: 'SYSTEM', title: 'Alpha notice', body: 'Alpha body', read: true, createdAt: t },
      { id: 902, kind: 'SYSTEM', title: 'Bravo notice', body: 'Bravo body', read: true, createdAt: t - 1000 }
    ];
    let hold = null;
    await context.route(/\/api\/notifications(\?[^/]*)?$/, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const snapshot = { items: rows.slice(), unread: 0 };
      if (hold) { const gate = hold; hold = null; await gate; }
      return r.fulfill(json(snapshot));
    });
    await context.route(/\/api\/notifications\/90\d$/, (r) => {
      if (r.request().method() === 'DELETE') rows = rows.filter(n => n.id !== 901);
      return r.fulfill(json({}));
    });
    await page.goto(`${JAR}/notifications`);
    const alpha = page.getByRole('button', { name: /^Open notification: Alpha notice/ });
    await expect(alpha).toBeVisible({ timeout: 20_000 });
    // The bell tells the page to reload (it marked rows read); that read is slow.
    let release;
    hold = new Promise((ok) => { release = ok; });
    const stale = page.waitForResponse((res) => /\/api\/notifications$/.test(new URL(res.url()).pathname) && res.request().method() === 'GET');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('sb:notifications-changed', { detail: { from: 'bell' } })));
    await expect.poll(() => hold === null).toBe(true);
    // Delete Alpha: its own reload lands first.
    await page.getByRole('button', { name: /^Delete this notification: Alpha notice/ }).click();
    await expect(alpha).toHaveCount(0);
    release();
    await (await stale).finished();
    await settle(page);
    await expect(alpha).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Open notification: Bravo notice/ })).toBeVisible();
    await context.close();
  });
});

// What the router's navigate() does: push the URL and tell the app.
async function spaGo(page, path) {
  await page.evaluate((p) => {
    history.pushState({}, '', p);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

test.describe('pass184 · Stall refetch lands on its own stall (real jar, writes stubbed)', () => {
  test('a slow refetch after Block does not replace the stall opened since', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
    await page.goto(`${JAR}/stall/3`);
    const pixel = page.getByRole('heading', { name: /^PixelPusher(, Verified)?$/ });
    const ghost = page.getByRole('heading', { name: /^GhostlyDeals(, Verified)?$/ });
    await expect(pixel).toBeVisible({ timeout: 20_000 });
    // Hold the refetch Block makes; the block itself is a stubbed POST.
    let release;
    const gate = new Promise((ok) => { release = ok; });
    let held = false;
    await context.route(`${JAR}/api/listings/stall/3`, async (r) => { held = true; await gate; return r.fallback(); });
    const refetch = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/listings/stall/3');
    await page.locator('[data-block-seller]').click({ timeout: 20_000 });
    await expect.poll(() => held).toBe(true);
    // Open another stall while it is held.
    await spaGo(page, '/stall/4');
    await expect(ghost).toBeVisible({ timeout: 20_000 });
    release();
    await (await refetch).finished();
    await settle(page);
    await expect(page).toHaveURL(/\/stall\/4$/);
    await expect(pixel).toHaveCount(0);
    await expect(ghost).toBeVisible();
    await context.close();
  });

  test('a follower count that lands after another stall opened is not put on it', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
    // Make stall 3's count stand out: 41 followers, so a follow makes it 42.
    await context.route(/\/api\/follows\/status\/3$/, (r) => r.fulfill(json({ sellerUserId: 3, following: false, followerCount: 41 })));
    await page.goto(`${JAR}/stall/3`);
    await expect(page.getByRole('heading', { name: /^PixelPusher(, Verified)?$/ })).toBeVisible({ timeout: 20_000 });
    const follow = page.getByRole('button', { name: /^\+\s*Follow/ });
    await expect(follow).toBeVisible({ timeout: 20_000 });
    let release;
    const gate = new Promise((ok) => { release = ok; });
    let held = false;
    const posted = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/follows/3');
    await context.route(/\/api\/follows\/3$/, async (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      held = true; await gate; return r.fulfill(json({ following: true }));
    });
    await follow.click();
    await expect.poll(() => held).toBe(true);
    // GhostlyDeals' own Follow button reads its status first.
    const status4 = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/follows/status/4');
    await spaGo(page, '/stall/4');
    await expect(page.getByRole('heading', { name: /^GhostlyDeals(, Verified)?$/ })).toBeVisible({ timeout: 20_000 });
    await (await status4).finished();
    await settle(page);
    // GhostlyDeals has no followers, so no Followers stat.
    const followers = page.locator('.stall-stat').filter({ hasText: /^Followers/ });
    await expect(followers).toHaveCount(0);
    release();
    await (await posted).finished();
    await settle(page);
    await expect(followers).toHaveCount(0);
    await context.close();
  });
});
