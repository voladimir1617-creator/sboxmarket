// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 236b: the Loadout Lab slot picker closed the moment an item was
// picked, before the save answered. A failed save (rate limit, dropped
// connection) left the slot empty with the picker gone and the search typed
// into it thrown away, and the second click of a double click landed on the
// slot that moved up under the pointer and opened that slot's picker.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { write = () => json({ ok: true }) } = {}) {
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
    return r.fallback();
  });
}

// Signed in as user 2, who owns the (stubbed) loadout #9236; the slot picker
// pool is the jar's own catalogue. `slots` is what the loadout read reports.
async function ownLoadout(page, slots, opts) {
  await useJar(page, opts);
  await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
  const me = await (await page.request.get(`${JAR}/api/auth/steam/me`)).json();
  await page.route(`${JAR}/api/loadouts/9236`, (r) => r.fulfill(json({
    loadout: { id: 9236, ownerUserId: me.id, ownerName: me.displayName, name: 'Pass236 Kit', visibility: 'PRIVATE', favorites: 0, totalValue: 0 },
    slots: Object.entries(slots).map(([slot, it]) => ({ slot, itemId: it.id, itemName: it.name, currentPrice: it.lowestPrice, locked: false })),
    favorited: false,
  })));
}
const catalogue = async (page) => (await (await page.request.get(`${JAR}/api/database?limit=500&sort=most_traded`)).json()).items;

test.describe('pass236b · loadout slot picker (real jar, writes stubbed)', () => {
  test('a failed pick keeps the picker open with its search', async ({ page }) => {
    let puts = 0;
    await ownLoadout(page, {}, {
      write: async (p) => {
        if (/\/slot\//.test(p)) { puts++; await later(300); return json({ code: 'RATE_LIMITED', message: 'Too many requests — wait 30 seconds.' }, 429); }
        return json({ ok: true });
      },
    });
    const jacket = (await catalogue(page)).find((i) => i.category === 'Jackets');
    await page.goto(`${JAR}/loadout/9236`);
    await page.getByRole('button', { name: 'Add an item to the Jackets slot' }).click({ timeout: 20_000 });
    const filter = page.getByRole('textbox', { name: 'Filter Jackets items' });
    await filter.fill(jacket.name.slice(0, 4));
    await page.getByRole('button', { name: new RegExp(`^Add ${jacket.name} to the Jackets slot`) }).click();
    await expect(page.locator('.sale-toast').first()).toContainText('Could not fill the Jackets slot');
    expect(puts).toBe(1);
    // Still there to pick again, search and all.
    await expect(filter).toBeVisible();
    await expect(filter).toHaveValue(jacket.name.slice(0, 4));
    await expect(page.getByRole('button', { name: new RegExp(`^Add ${jacket.name} to the Jackets slot`) })).toBeVisible();
  });

  test('a double click on a picker item fills that slot and opens no other slot\'s picker', async ({ page }) => {
    const items = await catalogue(page);
    const slots = {};
    let puts = 0;
    await ownLoadout(page, slots, {
      write: async (p, req) => {
        if (/\/slot\//.test(p)) {
          puts++;
          await later(300);
          const id = JSON.parse(req.postData() || '{}').itemId;
          slots[decodeURIComponent(p.split('/').pop())] = items.find((i) => i.id === id);
        }
        return json({ ok: true });
      },
    });
    await page.goto(`${JAR}/loadout/9236`);
    await page.getByRole('button', { name: 'Add an item to the Hats slot' }).click({ timeout: 20_000 });
    const rows = page.locator('.loadout-picker-item');
    await expect(rows.first()).toBeVisible();
    const n = await rows.count();
    await rows.nth(Math.min(4, n - 1)).dblclick();
    await expect(page.getByRole('button', { name: 'Clear Hats slot' })).toBeVisible();
    await page.waitForTimeout(300);
    await expect(page.locator('.loadout-picker')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Clear Hats slot' })).toBeFocused();
    expect(puts).toBe(1);
  });
});
