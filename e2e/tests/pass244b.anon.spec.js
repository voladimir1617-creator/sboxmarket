// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 244b: the Sell page's Steam sync refusal wording and the
// Re-sync now focus (never prices, fees, the bulk bar or listing).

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

const NAMES = ['Wizard Hat', 'Lunar Trousers', 'Red Scarf', 'Blue Cap', 'Iron Boots', 'Gold Ring', 'Silk Gloves', 'Moon Cape'];
const STEAM = NAMES.map((name, i) => ({ assetId: String(1000 + i), name, rarity: i % 2 ? 'Rare' : 'Standard', tradable: true, quantity: 1, listableQuantity: 1 }));
const PLATFORM = NAMES.map((name, i) => ({ id: 500 + i, item: { id: 9000 + i, name, rarity: i % 2 ? 'Rare' : 'Standard' } }));
const inventories = (p) => (p === '/api/steam/inventory' ? json({ items: STEAM, count: STEAM.length })
  : p === '/api/listings/inventory' ? json(PLATFORM) : null);
const cards = (page) => page.locator('.inventory-grid .inventory-item');

test.describe('pass244b · Sell page inventory search, sync and failed states (real jar, writes stubbed)', () => {
  test('Sync Steam: a refused sync names the server\'s reason instead of "try again in a few minutes"', async ({ page }) => {
    await useJar(page, {
      read: inventories,
      write: (p) => (p === '/api/steam/sync'
        ? json({ code: 'RATE_LIMITED', message: 'Too many requests. Wait a minute and try again.' }, 429)
        : json({ ok: true })),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/sell`);
    await page.getByRole('button', { name: 'Sync Steam' }).click({ timeout: 20_000 });
    await expect(page.locator('.sale-toast').first()).toContainText('Could not sync your Steam inventory. Too many requests. Wait a minute and try again.');
  });

  test('Re-sync now: when the sync fills the inventory, focus stays on the Steam Inventory tab, not <body>', async ({ page }) => {
    let synced = false;
    await useJar(page, {
      read: (p) => (p === '/api/steam/inventory' ? json(synced ? { items: STEAM, count: STEAM.length } : { items: [], count: 0 }) : null),
      write: async (p) => {
        if (p === '/api/steam/sync') { await later(300); synced = true; return json({ ok: true, inventorySize: STEAM.length }); }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/sell`);
    const resync = page.getByRole('button', { name: 'Re-sync now' });
    await resync.focus({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    await expect(cards(page)).toHaveCount(STEAM.length);
    await expect(page.getByRole('button', { name: /^Steam Inventory/ })).toBeFocused();
  });

});
