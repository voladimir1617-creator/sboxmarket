// @ts-check
const { test, expect } = require('@playwright/test');
const { answer } = require('./ask');

// Defect pass 221b: the notification bell left open over the Profile,
// Settings and other panel pages after a click on the page, and the
// saved-searches list (Clear all, deleting the last one, updating one at
// the 10-search cap).

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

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
// Signed-out saved searches live in this browser; seed them once per test.
async function seedSaved(page, list) {
  await page.addInitScript((l) => {
    try {
      if (sessionStorage.getItem('pass221b_seeded')) return;
      sessionStorage.setItem('pass221b_seeded', '1');
      localStorage.setItem('sb_saved_searches', JSON.stringify(l));
    } catch (_) {}
  }, list);
}
const preset = (id, name, category = 'All') => ({ id, name, search: '', category, rarity: 'All', sort: 'price_desc', minPrice: '', maxPrice: '' });

test.describe('pass221b · notification bell (real jar)', () => {
  test('a click on the Profile or Settings page closes the open bell', async ({ page }) => {
    await useJar(page);
    await signIn(page, 3);
    const bell = page.locator('button[aria-controls="notif-dropdown-panel"]');
    for (const path of ['/profile/personal', '/settings']) {
      await page.goto(`${JAR}${path}`);
      await bell.click({ timeout: 20_000 });
      await expect(page.locator('#notif-dropdown-panel')).toBeVisible();
      // A plain spot on the page, well away from the header.
      await page.mouse.click(300, 700);
      await expect(page.locator('#notif-dropdown-panel')).toHaveCount(0);
      await expect(bell).toHaveAttribute('aria-expanded', 'false');
    }
  });
});

test.describe('pass221b · saved searches (real jar, signed out)', () => {
  test('Clear all says what it did and hands focus to Save search', async ({ page }) => {
    await useJar(page);
    await seedSaved(page, [preset(1, 'Hats', 'Hats'), preset(2, 'Boots', 'Boots')]);
    await page.goto(`${JAR}/market`);
    const saved = page.getByRole('combobox', { name: 'Apply a saved search' });
    await saved.focus({ timeout: 20_000 });
    await saved.selectOption('del:all');
    await answer(page, 'Delete all');
    await expect(saved).toHaveCount(0);
    await expect(page.locator('.sale-toast').first()).toContainText('Cleared 2 saved searches.');
    await expect(page.getByRole('button', { name: 'Save search' })).toBeFocused();
  });

  test('deleting the last saved search hands focus to Save search', async ({ page }) => {
    await useJar(page);
    await seedSaved(page, [preset(1, 'Hats', 'Hats')]);
    await page.goto(`${JAR}/market`);
    const saved = page.getByRole('combobox', { name: 'Apply a saved search' });
    await saved.focus({ timeout: 20_000 });
    await saved.selectOption('del:1');
    await answer(page, 'Delete search');
    await expect(page.locator('.sale-toast').first()).toContainText('Saved search "Hats" deleted.');
    await expect(saved).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save search' })).toBeFocused();
  });

  test('with 10 saved, saving again under an existing name updates that one', async ({ page }) => {
    await useJar(page);
    const ten = [preset(1, 'Hats', 'Hats'), ...Array.from({ length: 9 }, (_, i) => preset(10 + i, 'Preset ' + i))];
    await seedSaved(page, ten);
    await page.goto(`${JAR}/market`);
    const saved = page.getByRole('combobox', { name: 'Apply a saved search' });
    await saved.selectOption('1', { timeout: 20_000 });
    await page.getByRole('button', { name: 'Save search' }).click();
    // The drawer opens (named after the filters, so "Hats") instead of "slot limit reached".
    const name = page.getByRole('textbox', { name: 'Saved search name' });
    await expect(name).toHaveValue('Hats');
    await name.press('Enter');
    await answer(page, 'Replace search');
    await expect(page.locator('.sale-toast').first()).toContainText('Updated search "Hats"');
    await expect(saved.locator('option')).toHaveCount(1 + 10 + 1 + 10 + 1);
  });
});
