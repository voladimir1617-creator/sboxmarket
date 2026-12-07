// @ts-check
const { test, expect } = require('@playwright/test');
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
async function signedIn(page) {
  await page.addInitScript(() => { window.confirm = () => true; });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}

// Defect pass 212: a follow, unblock or loadout write still out when the page
// is left and reopened. The reopened page read the old state, then the
// write's toast said the opposite of what was on screen.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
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
// Leave for the market in-app, then come straight Back.
async function leaveAndReturn(page) {
  await page.evaluate(() => { history.pushState({}, '', '/market'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.waitForTimeout(100);
  await page.goBack();
}

test.describe('pass212 · writes still out when the page is left and reopened (real jar, writes stubbed)', () => {
  test('stall Follow: the reopened stall shows Following once the follow lands', async ({ page }) => {
    let followed = false;
    await useJar(page, {
      // The stubbed follow is what the status read reports once it lands.
      read: (p) => (p === '/api/follows/status/2' ? json({ following: followed, followerCount: followed ? 1 : 0 }) : null),
      write: async (p) => {
        if (p === '/api/follows/2') { await later(3000); followed = true; }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /^\+\s*Follow/ }).click({ timeout: 20_000 });
    await leaveAndReturn(page);
    await expect(page.locator('.sale-toast').first()).toContainText(/Following @AtlasTrades/, { timeout: 8000 });
    // The button agrees with the toast instead of still offering "Follow".
    await expect(page.getByRole('button', { name: /^.?\s*Following/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^\+\s*Follow/ })).toHaveCount(0);
  });

  test('Profile Blocked: the reopened list drops a user once the unblock lands', async ({ page }) => {
    let blocked = true;
    await useJar(page, {
      read: (p) => (p === '/api/profile/blocks'
        ? json({ items: blocked ? [{ blockedUserId: 2, blockedName: 'AtlasTrades', createdAt: Date.now() }] : [], total: blocked ? 1 : 0 })
        : null),
      write: async (p) => {
        if (p === '/api/profile/blocks/2') { await later(3000); blocked = false; }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const unblock = page.locator('[data-unblock="2"]');
    await unblock.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await unblock.click();
    await leaveAndReturn(page);
    await expect(page.locator('.sale-toast').first()).toContainText(/unblocked/, { timeout: 8000 });
    // The row the toast says is unblocked is not still listed with its Unblock button.
    await expect(page.locator('[data-unblock="2"]')).toHaveCount(0);
  });
});

test.describe('pass212 · Loadout Lab write still out across Back (stubbed)', () => {
  test('visibility: the reopened loadout reads Public once the change lands', async ({ page }) => {
    let vis = 'PRIVATE';
    const loadout = () => ({ id: 77, name: 'Night set', ownerUserId: ME.id, ownerName: ME.displayName, visibility: vis, favorites: 0, totalValue: 0, filledSlots: 0 });
    await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
    await signedIn(page);
    await page.route('**/api/loadouts/mine', (r) => r.fulfill(json([loadout()])));
    await page.route('**/api/loadouts/77', async (r) => {
      if (r.request().method() === 'PUT') { await later(2500); vis = 'PUBLIC'; return r.fulfill(json({ ok: true })); }
      return r.fulfill(json({ loadout: loadout(), slots: [], favorited: false }));
    });
    await page.goto('/loadout/77');
    await page.getByRole('button', { name: 'Private', exact: true }).click();
    await page.getByRole('button', { name: '← Back' }).click();
    await page.waitForTimeout(100);
    await page.goBack();
    await expect(page.locator('.sale-toast').first()).toContainText(/Night set.* is now PUBLIC/, { timeout: 8000 });
    await expect(page.getByRole('button', { name: 'Public', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Private', exact: true })).toHaveCount(0);
  });
});
