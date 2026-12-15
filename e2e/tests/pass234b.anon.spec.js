// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 234b: Loadout Lab + Create — the saved name in the toast, focus
// on the new loadout, and the list re-read after a Cancel.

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

const SLOTS = ['Hats', 'Jackets', 'Shirts', 'Pants', 'Gloves', 'Boots', 'Accessories', 'Misc'];
// The server keeps "Kit bold" from a typed "Kit <b>bold</b>" (tags are dropped).
const NEW = { id: 9234, name: 'Kit bold', ownerUserId: 3, ownerName: 'carol', visibility: 'PUBLIC', favorites: 0, totalValue: 0 };
const newLoadoutReads = (p) => {
  if (p === '/api/loadouts/9234') {
    return json({ loadout: NEW, slots: SLOTS.map((slot, i) => ({ id: 90000 + i, loadoutId: NEW.id, slot, itemId: null, locked: false })), favorited: false });
  }
  if (p === '/api/loadouts/mine') return json([]);
  return null;
};
async function createFromLab(page, name, { slow = 0 } = {}) {
  await useJar(page, {
    read: newLoadoutReads,
    write: async (p) => {
      if (p === '/api/loadouts') { if (slow) await later(slow); return json(NEW); }
      return json({ ok: true });
    },
  });
  await signIn(page, 3);
  await page.goto(`${JAR}/loadout`);
  await page.locator('.loadout-tabs').getByRole('button', { name: '+ Create' }).click({ timeout: 20_000 });
  const box = page.getByRole('textbox', { name: 'New loadout name' });
  await box.fill(name);
  await box.press('Enter');
  return box;
}

test.describe('pass234b · Loadout Lab + Create (real jar, writes and the new loadout stubbed)', () => {
  test('the Created toast names the loadout as the server saved it, not the typed markup', async ({ page }) => {
    await createFromLab(page, 'Kit <b>bold</b>');
    const toast = page.locator('#sb-toast-host').getByText(/Created loadout/);
    await expect(toast).toBeVisible({ timeout: 8000 });
    await expect(toast).toContainText('Created loadout "Kit bold".');
    await expect(toast).not.toContainText('<b>');
  });

  test('after Create, focus lands on the new loadout\'s first + Add, not the page body', async ({ page }) => {
    await createFromLab(page, 'Kit bold');
    await expect(page).toHaveURL(/\/loadout\/9234$/, { timeout: 8000 });
    await expect(page.getByRole('button', { name: 'Add an item to the Hats slot' })).toBeFocused({ timeout: 8000 });
  });

  test('a create cancelled while saving, then My Loadouts: the list is mine, not Discover\'s', async ({ page }) => {
    const OTHER = { id: 9235, name: 'Someone Elses Kit', ownerUserId: 2, ownerName: 'AtlasTrades', visibility: 'PUBLIC', favorites: 3, totalValue: 0, filledSlots: 0 };
    await useJar(page, {
      read: (p) => {
        if (p === '/api/loadouts/discover') return json([OTHER]);
        if (p === '/api/loadouts/mine' || p === '/api/loadouts/favorites') return json([]);
        return null;
      },
      write: async (p) => {
        if (p === '/api/loadouts') { await later(1500); return json(NEW); }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout`);
    await expect(page.getByRole('link', { name: /Someone Elses Kit/ }).first()).toBeVisible({ timeout: 20_000 });
    await page.locator('.loadout-tabs').getByRole('button', { name: '+ Create' }).click();
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await box.fill('Kit bold');
    await box.press('Enter');
    await box.press('Escape');
    await page.getByRole('tab', { name: 'My Loadouts' }).click();
    // My Loadouts waits for the create to land, then reads; the Cancel's
    // re-read must not put Discover's loadouts under it.
    await expect(page.locator('#sb-toast-host').getByText(/Created loadout/)).toBeVisible({ timeout: 8000 });
    await page.waitForTimeout(1000);
    await expect(page).toHaveURL(/\/loadout\?view=mine$/);
    await expect(page.getByRole('link', { name: /Someone Elses Kit/ })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'No loadouts yet' })).toBeVisible();
  });
});
