// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 246: Profile > Personal > Following list.
// - A bell pressed on a seller already unfollowed elsewhere (the stall,
//   another tab, or Unfollow all here) said "Could not mute pings… Not found"
//   and left the stale row up, its bell never able to save.
// - The list was drawn before the sellers' names came, so every row first
//   read "Seller #N" and then changed under the pointer.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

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
// Seeded sellers 2, 4 and 5: AtlasTrades, GhostlyDeals, EmberWolf.
const FOLLOWS = [2, 4, 5].map((s, i) => ({ id: 900 + i, sellerUserId: s, createdAt: Date.now() - i * 1000, notificationsMuted: false }));
const followsRead = (p) => (p === '/api/follows' ? json(FOLLOWS) : null);
const gone = json({ code: 'NOT_FOUND', message: 'Not found' }, 404);

test.describe('pass246 · Profile Following list (real jar, writes stubbed)', () => {
  test('a bell on a seller unfollowed elsewhere drops the row instead of "Could not mute… Not found"', async ({ page }) => {
    await useJar(page, { read: followsRead, write: (p) => (p === '/api/follows/2/mute' ? gone : json({ ok: true })) });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const list = page.getByRole('list', { name: 'Sellers you follow' });
    await list.getByRole('button', { name: 'Mute new-listing pings from AtlasTrades', exact: true }).click({ timeout: 20_000 });
    await expect(page.locator('.sale-toast').first()).toContainText('You no longer follow @AtlasTrades.');
    await expect(list.getByRole('link', { name: 'AtlasTrades', exact: true })).toHaveCount(0);
    await expect(page.locator('.sale-toast', { hasText: 'Could not mute' })).toHaveCount(0);
    // Focus takes the bell now in its place, not <body>.
    await expect(list.getByRole('button', { name: 'Mute new-listing pings from GhostlyDeals', exact: true })).toBeFocused();
  });

  test('a bell still saving when Unfollow all lands does not toast "Could not mute… Not found"', async ({ page }) => {
    await useJar(page, {
      read: followsRead,
      write: async (p) => {
        if (p === '/api/follows/2/mute') { await later(1500); return gone; }
        if (p === '/api/follows') return json({ unfollowed: 3 });
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const list = page.getByRole('list', { name: 'Sellers you follow' });
    await list.getByRole('button', { name: 'Mute new-listing pings from AtlasTrades', exact: true }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Unfollow all sellers', exact: true }).click();
    await expect(page.locator('.sale-toast').first()).toContainText('Unfollowed 3 sellers.');
    await page.waitForTimeout(2000);
    await expect(page.locator('.sale-toast', { hasText: 'Could not mute' })).toHaveCount(0);
  });

  test('the list is drawn with the sellers\' names, not "Seller #N" first', async ({ page }) => {
    await useJar(page, {
      read: async (p, req, r) => {
        if (p === '/api/sellers/names') { await later(1500); return null; }
        return followsRead(p);
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const list = page.getByRole('list', { name: 'Sellers you follow' });
    await list.waitFor({ timeout: 20_000 });
    const first = await list.innerText();
    expect(first).not.toMatch(/Seller #\d/);
    await expect(list.getByRole('link', { name: 'AtlasTrades', exact: true })).toBeVisible();
  });
});
