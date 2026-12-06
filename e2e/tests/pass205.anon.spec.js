// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 205.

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


// Defect pass 205.
// - Item page "No active listings": its "browse Database to look it up" link
//   opened the Database with the viewer's saved "Listed only" box ticked, so
//   the very item it pointed at was filtered out ("0 results").
// - Loadout Lab: a new loadout that answered after Cancel was made (the toast
//   said so) but My Loadouts kept "No loadouts yet" until a reload.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }), init = () => {} } = {}) {
  await page.addInitScript(init);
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
    const body = await read(u.pathname, req);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

test.describe('pass205 · Database link from an unlisted item (real jar)', () => {
  test('the item page Database link shows that item even with Listed only saved', async ({ page }) => {
    await useJar(page, { init: () => {
      // Only the first page load: a later visit must still find the saved choice.
      try { if (!sessionStorage.getItem('p205')) { sessionStorage.setItem('p205', '1'); localStorage.setItem('sb_db_listed_only', '1'); } } catch (_) {}
    } });
    // Seed item 10 (Santa 2024 Jacket) has no active listings.
    await page.goto(`${JAR}/item/10`);
    await expect(page.getByRole('heading', { name: 'No active listings' })).toBeVisible({ timeout: 20_000 });
    await page.locator('#main a[href^="/db?q="]').click();
    await expect(page).toHaveURL(/\/db\?q=Santa/);
    const table = page.locator('table.db-table');
    await expect(table.getByText('Santa 2024 Jacket')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Listed only' })).not.toBeChecked();
    // The viewer's saved Listed only choice is kept for the next visit.
    expect(await page.evaluate(() => localStorage.getItem('sb_db_listed_only'))).toBe('1');
    await page.goto(`${JAR}/db`);
    await expect(page.getByRole('checkbox', { name: 'Listed only' })).toBeChecked();
  });
});

test.describe('pass205 · Loadout Lab create after Cancel (real jar, loadout reads stubbed)', () => {
  test('a loadout made after Cancel shows in My Loadouts', async ({ page }) => {
    // Seed data has no loadouts: the loadout reads and the create are stubbed.
    let created = false;
    const L = { id: 9105, name: 'Kit Pass205', ownerUserId: 3, ownerName: 'carol', visibility: 'PUBLIC', favorites: 0, totalValue: 0, filledSlots: 0 };
    await useJar(page, {
      read: (p) => {
        if (p === '/api/loadouts/mine') return json(created ? [L] : []);
        if (p === '/api/loadouts/discover' || p === '/api/loadouts/favorites') return json([]);
        return null;
      },
      write: async (p) => {
        if (p === '/api/loadouts') { await later(1500); created = true; return json(L); }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout?view=mine`);
    await expect(page.getByRole('heading', { name: 'No loadouts yet' })).toBeVisible({ timeout: 20_000 });
    await page.locator('.loadout-tabs').getByRole('button', { name: '+ Create' }).click();
    await page.getByRole('textbox', { name: 'New loadout name' }).fill('Kit Pass205');
    await page.getByRole('textbox', { name: 'New loadout name' }).press('Enter');
    await page.locator('.loadout-tabs').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#sb-toast-host').getByText(/Created loadout "Kit Pass205"/)).toBeVisible();
    // Still on My Loadouts, which now lists it.
    await expect(page).toHaveURL(/\/loadout\?view=mine$/);
    await expect(page.getByRole('link', { name: /Open loadout Kit Pass205/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No loadouts yet' })).toHaveCount(0);
  });
});
