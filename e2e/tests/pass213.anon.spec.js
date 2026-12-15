// @ts-check
const { test, expect } = require('@playwright/test');
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
async function signedIn(page) {
  await page.addInitScript(() => { window.confirm = () => true; });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}

// Defect pass 213: failed follow/block/loadout writes and a late bell mark-read.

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
// In-app navigation, as a link does.
const go = (page, path) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate', { state: {} })); }, path);
async function leaveAndReturn(page) {
  await go(page, '/market');
  await page.waitForTimeout(100);
  await page.goBack();
}
const boom = () => json({ code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' }, 500);

test.describe('pass213 · failed follow and block writes say what failed (real jar, writes stubbed)', () => {
  test('stall Follow that fails after the stall is reopened: still Follow, and the error names the follow', async ({ page }) => {
    await useJar(page, {
      write: async (p) => { if (p === '/api/follows/2') await later(2500); return boom(); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /^\+\s*Follow/ }).click({ timeout: 20_000 });
    await leaveAndReturn(page);
    const toast = page.locator('.sale-toast').first();
    await expect(toast).toContainText(/Something went wrong/, { timeout: 8000 });
    await expect(toast).toContainText(/Could not follow @AtlasTrades/);
    await expect(page.getByRole('button', { name: /^\+\s*Follow/ })).toBeVisible();
  });

  test('Profile Blocked: a failed Unblock names who is still blocked', async ({ page }) => {
    await useJar(page, {
      read: (p) => (p === '/api/profile/blocks'
        ? json({ items: [{ blockedUserId: 2, blockedName: 'AtlasTrades', createdAt: Date.now() }], total: 1 }) : null),
      write: async () => { await later(1500); return boom(); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const unblock = page.locator('[data-unblock="2"]');
    await unblock.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await unblock.click();
    await leaveAndReturn(page);
    await expect(page.locator('.sale-toast').first()).toContainText(/Could not unblock @AtlasTrades/, { timeout: 8000 });
    await expect(page.locator('[data-unblock="2"]')).toHaveCount(1);
  });
});

test.describe('pass213 · bell row mark-read answering late (real jar, notifications stubbed)', () => {
  test('a bell row whose mark-read answers after the user moved on does not pull them away', async ({ page }) => {
    const row = { id: 901, kind: 'NEW_LISTING_FROM_SELLER', title: 'New listing from AtlasTrades', body: 'Wizard Hat', path: '/loadout', read: false, createdAt: Date.now() };
    await useJar(page, {
      read: (p) => (p === '/api/notifications' ? json({ items: [row], unread: 1 })
        : p === '/api/notifications/unread-count' ? json({ unread: 1 }) : null),
      write: async (p) => {
        if (p === '/api/notifications/read-batch') { await later(6000); return boom(); }
        if (p === '/api/notifications/901/read') await later(2500);
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/help`);
    await page.getByRole('button', { name: /^Notifications/ }).click({ timeout: 20_000 });
    await page.getByRole('menuitem', { name: /New listing from AtlasTrades/ }).click();
    // The click opens the row's page at once ...
    await expect(page).toHaveURL(/\/loadout$/, { timeout: 1500 });
    // ... and a later move elsewhere is not undone when the write answers.
    await go(page, '/faq');
    await page.waitForTimeout(3000);
    await expect(page).toHaveURL(/\/faq$/);
  });
});

test.describe('pass213 · Loadout Lab write that fails across Back (stubbed)', () => {
  test('visibility: a failed Make public leaves Private and names the loadout', async ({ page }) => {
    const loadout = () => ({ id: 77, name: 'Night set', ownerUserId: ME.id, ownerName: ME.displayName, visibility: 'PRIVATE', favorites: 0, totalValue: 0, filledSlots: 0 });
    await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
    await signedIn(page);
    await page.route('**/api/loadouts/mine', (r) => r.fulfill(json([loadout()])));
    await page.route('**/api/loadouts/77', async (r) => {
      if (r.request().method() === 'PUT') { await later(2000); return r.fulfill(boom()); }
      return r.fulfill(json({ loadout: loadout(), slots: [], favorited: false }));
    });
    await page.goto('/loadout/77');
    await page.getByRole('button', { name: 'Private', exact: true }).click();
    await page.getByRole('button', { name: '← Back' }).click();
    await page.waitForTimeout(100);
    await page.goBack();
    await expect(page.locator('.sale-toast').first()).toContainText(/Could not make .Night set. public/, { timeout: 8000 });
    await expect(page.getByRole('button', { name: 'Private', exact: true })).toBeVisible();
  });

  test('slot picker: a slow pick in one slot does not take focus from the next slot\'s filter', async ({ page }) => {
    let slots = [];
    const loadout = () => ({ id: 77, name: 'Night set', ownerUserId: ME.id, ownerName: ME.displayName, visibility: 'PRIVATE', favorites: 0, totalValue: 0, filledSlots: slots.length });
    await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
    await signedIn(page);
    await page.route('**/api/database?**', (r) => r.fulfill(json({ items: [
      { id: 11, name: 'Wizard Hat', category: 'Hats', lowestPrice: 2 },
      { id: 12, name: 'Coat of Arms', category: 'Jackets', lowestPrice: 3 },
      { id: 13, name: 'Cozy Coat', category: 'Jackets', lowestPrice: 4 },
    ], total: 3, indexed: 3 })));
    await page.route('**/api/loadouts/77/slot/**', async (r) => {
      await later(1500);
      slots = [{ slot: 'Hats', itemId: 11, itemName: 'Wizard Hat', snapshotPrice: 2 }];
      return r.fulfill(json({ ok: true }));
    });
    await page.route('**/api/loadouts/77', (r) => r.fulfill(json({ loadout: loadout(), slots, favorited: false })));
    await page.goto('/loadout/77');
    await page.getByRole('button', { name: 'Add an item to the Hats slot' }).click();
    await page.getByRole('button', { name: /^Add Wizard Hat to the Hats slot/ }).click();
    // On to the next slot while the Hats pick is still saving.
    await page.getByRole('button', { name: 'Add an item to the Jackets slot' }).click();
    const filter = page.getByRole('textbox', { name: 'Filter Jackets items' });
    await expect(filter).toBeFocused();
    await page.keyboard.type('co');
    await expect(page.getByRole('button', { name: 'Clear Hats slot' })).toBeVisible({ timeout: 8000 });
    await page.waitForTimeout(300);
    await expect(filter).toBeFocused();
    await page.keyboard.type('zy');
    await expect(filter).toHaveValue('cozy');
  });
});
