// @ts-check
const { test, expect } = require('@playwright/test');
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
// Local runs serve the static copy under test from STATIC; in CI the server serves its own.
const STATIC = process.env.STATIC || '';
async function signedIn(page, me = ME) {
  if (STATIC) {
    await page.route((u) => !u.pathname.startsWith('/api/') && /^(localhost|127\.0\.0\.1)$/.test(u.hostname), async (r) => {
      const u = new URL(r.request().url());
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    });
  }
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(me || { signedIn: false })));
}

// Defect pass 217: a Notifications page reopened while Mark all read was out
// kept the rows unread; Collapse on a long stall review list left a phone far
// below the list; Back from an item to the Database landed at the page's foot.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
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

const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
const toasts = (page) => page.locator('.sale-toast');
// Leave for the market in-app, then come straight Back.
async function leaveAndReturn(page) {
  await page.evaluate(() => { history.pushState({}, '', '/market'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.waitForTimeout(150);
  await page.goBack();
}

test.describe('pass217 · notifications, stall reviews, database Back', () => {
  test('Notifications: a page reopened while Mark all read is out shows the rows read once it lands', async ({ page }) => {
    let landed = false;
    const row = (id) => ({ id, kind: 'NEW_LISTING_FROM_SELLER', title: `New listing ${id}`, body: 'Wizard Hat', read: landed, createdAt: Date.now() - id * 1000 });
    await signedIn(page);
    await page.route('**/api/notifications**', async (r) => {
      const p = new URL(r.request().url()).pathname;
      if (r.request().method() !== 'GET') { await later(2500); landed = true; return r.fulfill(json({ ok: true })); }
      return r.fulfill(p.endsWith('unread-count') ? json({ unread: landed ? 0 : 2 }) : json({ items: [row(1), row(2)], unread: landed ? 0 : 2 }));
    });
    await page.goto('/notifications');
    await page.getByRole('button', { name: 'Mark all read', exact: true }).click();
    await leaveAndReturn(page);
    await expect(toasts(page).filter({ hasText: 'Marked 2 notifications read.' })).toHaveCount(1, { timeout: 8000 });
    // The reopened list agrees with the toast instead of keeping both rows unread.
    await expect(page.getByRole('heading', { name: 'Notifications · 0 unread' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Unread\s*0$/ })).toBeVisible();
  });

  test('Stall reviews: Collapse on a phone brings the list back into view', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    const reviews = Array.from({ length: 40 }, (_, i) => ({ id: 900 + i, rating: (i % 5) + 1, comment: `Review ${i}`, fromDisplayName: `buyer${i}`, createdAt: Date.now() - i * 3600e3, helpfulCount: 0 }));
    await useJar(page, { read: (p) => (p === '/api/reviews/user/2' ? json(reviews) : null) });
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /Show all 40 reviews/ }).click({ timeout: 20_000 });
    const collapse = page.getByRole('button', { name: /Collapse to 10/ });
    await collapse.scrollIntoViewIfNeeded();
    await collapse.click();
    // The pressed button (now "Show all 40") is on screen, not 30 rows up.
    await expect(page.getByRole('button', { name: /Show all 40 reviews/ })).toBeInViewport();
    await expect(page.getByRole('button', { name: /Show all 40 reviews/ })).toBeFocused();
  });

  test('Database: Back from an item lands where the list was left', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await useJar(page, {
      // A list that answers a moment after the page renders, as on a real connection.
      read: async (p, req, r) => (p === '/api/database' ? (await later(400), { response: await r.fetch() }) : null),
    });
    await page.goto(`${JAR}/db?sort=newest`);
    const link = page.locator('tbody .db-row a.db-name').nth(24);
    await link.scrollIntoViewIfNeeded({ timeout: 20_000 });
    const before = await page.evaluate(() => window.scrollY);
    expect(before).toBeGreaterThan(1000);
    await link.click();
    await page.waitForURL(/\/item\/\d+/);
    await expect(page.locator('h1').first()).toBeVisible();
    await page.goBack();
    await expect(page.locator('tbody .db-row a.db-name').nth(24)).toBeVisible();
    await page.waitForTimeout(600);
    // Not the page's foot (where the footer pulled it once the rows came in).
    const after = await page.evaluate(() => window.scrollY);
    expect(Math.abs(after - before)).toBeLessThan(120);
    await expect(page.locator('tbody .db-row a.db-name').nth(24)).toBeInViewport();
  });
});
