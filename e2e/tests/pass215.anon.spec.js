// @ts-check
const { test, expect } = require('@playwright/test');
const { answer } = require('./ask');

// Defect pass 215: saved searches whose save or delete fails late, the
// account menu across a sign-out and sign-in in another tab, and Loadout Lab
// names made only of invisible characters.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
const boom = () => json({ code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' }, 500);

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
  await page.addInitScript(() => {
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

const PRESETS = [
  { id: 11, name: 'Cheap hats', q: 'hat', category: 'All', rarity: 'All', sort: 'price_desc' },
  { id: 12, name: 'Gloves', q: 'gloves', category: 'All', rarity: 'All', sort: 'price_desc' },
];
// Signed in as user 3 with two presets already synced to this browser.
async function marketWithPresets(page, write, hold = null) {
  await page.addInitScript((list) => {
    try {
      localStorage.setItem('sb_saved_searches', JSON.stringify(list));
      localStorage.setItem('sb_saved_searches_synced:3', '1');
    } catch (_) {}
  }, PRESETS);
  await useJar(page, { read: (p) => (p === '/api/saved-searches' ? json(PRESETS) : null), write });
  if (hold) await page.route('**/api/auth/steam/me', async (r) => { await hold; await r.fallback(); });
  await signIn(page, 3);
  await page.goto(`${JAR}/market`);
  const pick = page.getByRole('combobox', { name: 'Apply a saved search' });
  await expect(pick).toContainText('Saved (2)', { timeout: 20_000 });
  return pick;
}
const presetNames = (pick) => pick.locator('option:not([value^="del"]):not([value=""])').allTextContents();

test.describe('pass215 · saved searches that fail late (real jar, writes stubbed)', () => {
  test('a delete that fails after another preset was deleted brings back only its own preset and names it', async ({ page }) => {
    const pick = await marketWithPresets(page, async (p, req) => {
      if (req.method() === 'DELETE' && p === '/api/saved-searches/11') { await later(1500); return boom(); }
      return json({ ok: true });
    });
    await pick.selectOption('del:11');
    await answer(page, 'Delete search');
    await pick.selectOption('del:12');
    await answer(page, 'Delete search');
    await expect(page.locator('.sale-toast').first()).toContainText('Could not delete saved search "Cheap hats"', { timeout: 8000 });
    await expect.poll(() => presetNames(pick)).toEqual(['Cheap hats']);
  });

  test('a question opened before the account has loaded stays open, and its answer reaches the server', async ({ page }) => {
    const sent = [];
    let known;
    const wait = new Promise((ok) => { known = ok; });
    const pick = await marketWithPresets(page, async (p, req) => { sent.push(`${req.method()} ${p}`); return json({ ok: true }); }, wait);
    await pick.selectOption('del:11');
    await expect(page.getByRole('alertdialog')).toBeVisible();
    known();
    await expect(page.locator('.user-chip')).toBeAttached({ timeout: 10_000 });
    await answer(page, 'Delete search');
    await expect.poll(() => sent).toContain('DELETE /api/saved-searches/11');
  });

  test('a save that fails after a preset was deleted takes back only the new preset and names it', async ({ page }) => {
    const pick = await marketWithPresets(page, async (p, req) => {
      if (req.method() === 'POST' && p === '/api/saved-searches') { await later(1500); return boom(); }
      return json({ ok: true });
    });
    await pick.selectOption({ label: 'Gloves' });
    await page.getByRole('button', { name: 'Save search' }).click();
    const name = page.getByRole('textbox', { name: 'Saved search name' });
    await name.fill('My gloves');
    await name.press('Enter');
    await pick.selectOption('del:11');
    await answer(page, 'Delete search');
    await expect(page.locator('.sale-toast').first()).toContainText('Could not save search "My gloves"', { timeout: 8000 });
    await expect.poll(() => presetNames(pick)).toEqual(['Gloves']);
  });
});

test.describe('pass215 · account menu across tabs (real jar, sign-in state stubbed)', () => {
  test('the account menu left open by a sign-out in another tab stays shut after signing back in', async ({ page, context }) => {
    let out = false;
    await useJar(page, { read: (p) => (p === '/api/auth/steam/me' && out ? json({ signedIn: false }) : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/market`);
    const chip = page.locator('.user-chip');
    await chip.click({ timeout: 20_000 });
    await expect(page.locator('#user-menu-panel')).toBeVisible();
    const other = await context.newPage();
    await other.goto(`${JAR}/robots.txt`);
    out = true;
    await other.evaluate(() => localStorage.setItem('sb_signed_out', String(Date.now())));
    await expect(chip).toHaveCount(0, { timeout: 8000 });
    out = false;
    await other.evaluate(() => localStorage.setItem('sb_signed_in', String(Date.now())));
    await expect(chip).toHaveAttribute('aria-expanded', 'false', { timeout: 8000 });
    await expect(page.locator('#user-menu-panel')).toHaveCount(0);
  });
});

test.describe('pass215 · Loadout Lab names of invisible characters (real jar, writes stubbed)', () => {
  test('Create and Rename stay off for a name of only filler or zero-width characters', async ({ page }) => {
    const sent = [];
    const mine = {
      loadout: { id: 977, ownerUserId: 3, ownerName: 'PixelPusher', name: 'Kit', visibility: 'PUBLIC', totalValue: 0, favorites: 0, createdAt: Date.now(), updatedAt: Date.now() },
      slots: [], favorited: false,
    };
    await useJar(page, {
      read: (p) => (p === '/api/loadouts/977' ? json(mine) : null),
      write: (p, req) => {
        if (!p.startsWith('/api/loadouts')) return json({ ok: true });
        sent.push(req.method() + ' ' + p);
        return json({ code: 'INVALID_NAME', message: 'Loadout name is required' }, 400);
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout`);
    await page.getByRole('button', { name: '+ Create' }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await box.fill('ㅤ​');
    await expect(page.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
    await box.press('Enter');
    await page.goto(`${JAR}/loadout/977`);
    await page.getByRole('button', { name: /Rename/ }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'New loadout name' }).fill('ㅤㅤ');
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await page.waitForTimeout(300);
    expect(sent).toEqual([]);
  });
});
