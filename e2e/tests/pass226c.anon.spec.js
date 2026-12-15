// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 226c: public loadouts opened by others (a Favorite or Clone
// refused because the loadout went private, Back from a slot's item) and the
// Loadout Lab slot picker's arrow keys.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const NOT_FOUND = json({ code: 'NOT_FOUND', message: 'Not found' }, 404);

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
// What the server answers for a loadout that went private: the lowest-id
// public one, marked as a redirect from the id asked for.
async function wentPrivate(r, id) {
  const res = await r.fetch({ url: `${JAR}/api/loadouts/999999` });
  return json({ ...(await res.json()), redirectedFrom: id });
}

test.describe('pass226c · a public loadout made private after it opened (real jar, writes stubbed)', () => {
  test('Favorite refused as not found says it went private and shows the loadout is gone', async ({ page }) => {
    let gone = false;
    await useJar(page, {
      read: (p, req, r) => (gone && p === '/api/loadouts/2' ? wentPrivate(r, 2) : null),
      write: (p) => { if (p === '/api/loadouts/2/favorite') { gone = true; return NOT_FOUND; } return json({ ok: true }); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/2`);
    await page.getByRole('button', { name: /Favorite/ }).click({ timeout: 20_000 });
    await expect(page.locator('.sale-toast').first()).toContainText(/private now or was deleted/);
    // The page no longer offers the loadout as if it were still there.
    await expect(page.getByText("Loadout #2 doesn't exist or is private")).toBeVisible();
  });

  test('Clone refused as not found says it went private and shows the loadout is gone', async ({ page }) => {
    let gone = false;
    await useJar(page, {
      read: (p, req, r) => (gone && p === '/api/loadouts/3' ? wentPrivate(r, 3) : null),
      write: (p) => { if (p === '/api/loadouts/3/clone') { gone = true; return NOT_FOUND; } return json({ ok: true }); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/3`);
    await page.getByRole('button', { name: /Clone/ }).click({ timeout: 20_000 });
    await expect(page.locator('.sale-toast').first()).toContainText(/Could not clone .* private now or was deleted/);
    await expect(page.getByText("Loadout #3 doesn't exist or is private")).toBeVisible();
  });
});

test.describe('pass226c · slot item links (real jar)', () => {
  test('phone: Back from a slot item returns to that slot with its link focused', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await useJar(page);
    await page.goto(`${JAR}/loadout/2`);
    const link = page.locator('.loadout-slot-name a').last();
    await link.scrollIntoViewIfNeeded({ timeout: 20_000 });
    const name = await link.innerText();
    await link.click();
    await page.waitForURL(/\/item\//);
    await expect(page.locator('h1').first()).toBeVisible({ timeout: 10_000 });
    await page.goBack();
    const back = page.locator('.loadout-slot-name a', { hasText: name }).last();
    await expect(back).toBeFocused({ timeout: 10_000 });
    await expect(back).toBeInViewport();
  });
});

test.describe('pass226c · Loadout Lab slot picker keys (real jar, writes stubbed)', () => {
  test('Up / Down step between the filter box and the items, Home / End from an item', async ({ page }) => {
    // Loadout 2 read as user 3's own, with an empty Hats slot to fill.
    await useJar(page, {
      read: async (p, req, r) => {
        if (p !== '/api/loadouts/2') return null;
        const body = await (await r.fetch()).json();
        body.loadout.ownerUserId = 3;
        body.slots = body.slots.map((s) => (s.slot === 'Hats' ? { slot: 'Hats', itemId: null, locked: false } : s));
        return json(body);
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/2`);
    await page.getByRole('button', { name: 'Add an item to the Hats slot' }).click({ timeout: 20_000 });
    const filter = page.getByRole('textbox', { name: 'Filter Hats items' });
    await expect(filter).toBeFocused();
    const items = page.locator('.loadout-picker-item');
    await expect(items.nth(2)).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('ArrowDown');
    await expect(items.nth(0)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(items.nth(1)).toBeFocused();
    await page.keyboard.press('End');
    await expect(items.last()).toBeFocused();
    await page.keyboard.press('Home');
    await expect(items.nth(0)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(filter).toBeFocused();
  });
});
