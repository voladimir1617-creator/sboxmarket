// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 247 (D): the Loadout Lab single loadout page's slot list.
// - A refused slot lock said "Could not lock or unlock the Hats slot", though
//   the press was one or the other.
// - A lock, clear or fill on a loadout deleted in another tab said only
//   "Not found." and the page went on offering the deleted loadout's slots;
//   Favorite and Clone say it is private now or was deleted and re-read it.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

const LID = 24799;
const slot = (name, itemId, locked) => ({
  slot: name, itemId, locked, itemName: itemId ? `Pass247 ${name} item` : null, itemEmoji: '◆', itemImageUrl: null, snapshotPrice: 0, currentPrice: 0,
});
const SLOTS = ['Hats', 'Jackets', 'Shirts', 'Pants', 'Gloves', 'Boots', 'Accessories', 'Wild'];

// Real jar for the page; user 3's own loadout is a stubbed read and every
// write is stubbed. `gone` flips once the stubbed write answers 404, after
// which the loadout's read goes to the jar (which no longer knows the id).
async function useJar(page, write) {
  const state = { gone: false };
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
    if (req.method() !== 'GET') {
      const res = await write(u.pathname, req);
      if (res.status === 404) state.gone = true;
      return r.fulfill(res);
    }
    if (u.pathname === `/api/loadouts/${LID}` && !state.gone) {
      return r.fulfill(json({
        loadout: { id: LID, ownerUserId: 3, ownerName: 'PixelPusher', name: 'Pass247 kit', visibility: 'PUBLIC', favorites: 0, totalValue: 0 },
        slots: SLOTS.map((n) => (n === 'Hats' ? slot(n, 1, false) : n === 'Jackets' ? slot(n, 6, true) : slot(n, null, false))),
        favorited: false,
      }));
    }
    return r.fallback();
  });
  return state;
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const NOT_FOUND = json({ code: 'NOT_FOUND', message: 'Not found' }, 404);
const toasts = (page) => page.locator('.sale-toast');

async function openKit(page) {
  await signIn(page, 3);
  await page.goto(`${JAR}/loadout/${LID}`);
  await expect(page.getByRole('button', { name: 'Lock Hats slot' })).toBeVisible({ timeout: 20_000 });
}

test.describe('pass247d · Loadout Lab slot list failed writes (real jar, writes stubbed)', () => {
  test('a refused lock or unlock names the one that failed', async ({ page }) => {
    await useJar(page, () => json({ code: 'BAD_REQUEST', error: 'Slot is busy.' }, 400));
    await openKit(page);
    await page.getByRole('button', { name: 'Lock Hats slot' }).click();
    await expect(toasts(page).filter({ hasText: 'Hats slot' })).toContainText('Could not lock the Hats slot of "Pass247 kit". Slot is busy.');
    await page.getByRole('button', { name: 'Unlock Jackets slot' }).click();
    await expect(toasts(page).filter({ hasText: 'Jackets slot' })).toContainText('Could not unlock the Jackets slot of "Pass247 kit". Slot is busy.');
    await expect(toasts(page).filter({ hasText: 'lock or unlock' })).toHaveCount(0);
  });

  test('clearing a slot of a loadout deleted elsewhere says so and leaves it', async ({ page }) => {
    await useJar(page, (p) => (p === `/api/loadouts/${LID}/slot/Hats` ? NOT_FOUND : json({ ok: true })));
    await openKit(page);
    await page.getByRole('button', { name: 'Clear Hats slot' }).click();
    await expect(toasts(page).filter({ hasText: 'Hats slot' })).toContainText('Could not clear the Hats slot of "Pass247 kit". It is private now or was deleted.');
    // Re-read: what a reload shows now, not the deleted loadout's slots.
    await expect(page.getByText(`Loadout #${LID} doesn't exist or is private`)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clear Hats slot' })).toHaveCount(0);
  });

  test('locking a slot of a loadout deleted elsewhere says so and leaves it', async ({ page }) => {
    await useJar(page, (p) => (p === `/api/loadouts/${LID}/slot/Hats/lock` ? NOT_FOUND : json({ ok: true })));
    await openKit(page);
    await page.getByRole('button', { name: 'Lock Hats slot' }).click();
    await expect(toasts(page).filter({ hasText: 'Hats slot' })).toContainText('Could not lock the Hats slot of "Pass247 kit". It is private now or was deleted.');
    await expect(page.getByText(`Loadout #${LID} doesn't exist or is private`)).toBeVisible();
  });

  test('filling a slot of a loadout deleted elsewhere says so and leaves it', async ({ page }) => {
    await useJar(page, (p) => (p === `/api/loadouts/${LID}/slot/Shirts` ? NOT_FOUND : json({ ok: true })));
    await openKit(page);
    await page.getByRole('button', { name: 'Add an item to the Shirts slot' }).click();
    const item = page.locator('.loadout-picker-item').first();
    await expect(item).toBeVisible({ timeout: 15_000 });
    await item.click();
    await expect(toasts(page).filter({ hasText: 'Shirts slot' })).toContainText('Could not fill the Shirts slot of "Pass247 kit". It is private now or was deleted.');
    await expect(page.getByText(`Loadout #${LID} doesn't exist or is private`)).toBeVisible();
  });
});
