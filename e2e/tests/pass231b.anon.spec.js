// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 231 (B): Loadout Lab editor and public loadout view.
// - The browser tab kept the name of a loadout that went private (or failed
//   to re-read) after the page swapped it out in place.
// - Rename offered Save, and sent it, for a change of only invisible
//   characters, then toasted "renamed" to the same name.
// - The slot picker's filter found nothing for a name pasted with a
//   trailing zero-width space.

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
// A loadout user 3 owns (stubbed read).
const OWNED = { loadout: { id: 92311, ownerUserId: 3, ownerName: 'PixelPusher', name: 'Night set', visibility: 'PRIVATE', favorites: 0, totalValue: 0 }, slots: [], favorited: false, currentTotal: 0 };

test.describe('pass231b · public loadout view title (real jar, writes stubbed)', () => {
  test('a loadout that went private after it opened no longer names the browser tab', async ({ page }) => {
    let gone = false;
    await useJar(page, {
      read: (p, req, r) => (gone && p === '/api/loadouts/2' ? wentPrivate(r, 2) : null),
      write: (p) => { if (p === '/api/loadouts/2/favorite') { gone = true; return NOT_FOUND; } return json({ ok: true }); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/2`);
    const h1 = page.locator('h1.info-modal-header');
    await expect(h1).not.toHaveText(/Loadout Lab|^$/, { timeout: 20_000 });
    const name = (await h1.innerText()).trim();
    await expect(page).toHaveTitle(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await page.getByRole('button', { name: /Favorite/ }).click();
    await expect(page.getByText("Loadout #2 doesn't exist or is private")).toBeVisible();
    // The tab names neither the gone loadout nor pretends it is still open.
    expect(await page.title()).not.toContain(name);
  });

  test('a re-read that fails says so in the browser tab, not the old name', async ({ page }) => {
    let gone = false;
    await useJar(page, {
      read: (p) => (gone && p === '/api/loadouts/3' ? json({ error: 'down' }, 503) : null),
      write: (p) => { if (p === '/api/loadouts/3/clone') { gone = true; return NOT_FOUND; } return json({ ok: true }); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/3`);
    const h1 = page.locator('h1.info-modal-header');
    await expect(h1).not.toHaveText(/Loadout Lab|^$/, { timeout: 20_000 });
    const name = (await h1.innerText()).trim();
    await page.getByRole('button', { name: /Clone/ }).click();
    await expect(page.getByRole('heading', { name: "Couldn't load this loadout" })).toBeVisible();
    await expect(page).toHaveTitle(/Couldn't load loadout/);
    expect(await page.title()).not.toContain(name);
  });
});

test.describe('pass231b · Loadout Lab editor (real jar, writes stubbed)', () => {
  test('Rename: a change of only a zero-width space offers no Save and sends nothing', async ({ page }) => {
    const writes = [];
    await useJar(page, {
      read: (p) => (p === '/api/loadouts/92311' ? json(OWNED) : null),
      write: (p, req) => { if (p.startsWith('/api/loadouts')) writes.push(req.method() + ' ' + p); return json({ ...OWNED.loadout }); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/92311`);
    await page.getByRole('button', { name: /Rename/ }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await box.fill('Night set​');
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await box.press('Enter');
    await expect(box).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(writes).toEqual([]);
    await expect(page.locator('.sale-toast', { hasText: /renamed/ })).toHaveCount(0);
  });

  test('slot picker: an item name pasted with a trailing zero-width space still lists it', async ({ page }) => {
    await useJar(page, { read: (p) => (p === '/api/loadouts/92311' ? json(OWNED) : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/92311`);
    await page.getByRole('button', { name: 'Add an item to the Hats slot' }).click({ timeout: 20_000 });
    const filter = page.getByRole('textbox', { name: 'Filter Hats items' });
    const first = page.locator('.loadout-picker-item').first();
    await expect(first).toBeVisible({ timeout: 15_000 });
    const itemName = (await first.locator('span').nth(1).innerText()).trim();
    await filter.fill(itemName + '​');
    await expect(page.locator('.loadout-picker-item', { hasText: itemName }).first()).toBeVisible();
    await expect(page.getByText('No items match.')).toHaveCount(0);
  });
});
