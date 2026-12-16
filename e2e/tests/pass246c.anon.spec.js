// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 246 (C): the market search box's Recent searches list.
// - A box holding only invisible characters (a pasted U+3164 or U+200B)
//   looked empty but hid the list, so it could not be reached.
// - Searches kept before the box dropped invisible characters and doubled
//   spaces showed as a second "hat" row beside the clean one, and
//   "wizard  hat" ran as typed.
// - Clear all in another tab came back with this tab's next search.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
// `recent` seeds the stored Recent searches once per tab (not again on reload).
async function useJar(page, recent) {
  await page.addInitScript((rs) => {
    window.confirm = () => true;
    try {
      localStorage.setItem('sb_cookie_consent', 'all');
      if (rs && !sessionStorage.getItem('pass246c-seeded')) {
        sessionStorage.setItem('pass246c-seeded', '1');
        localStorage.setItem('sb_recent_searches', JSON.stringify(rs));
      }
    } catch (_) {}
  }, recent || null);
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    return r.fallback();
  });
}
const searchBox = (page) => page.getByRole('combobox', { name: 'Search listings' });
const recentList = (page) => page.getByRole('listbox', { name: 'Recent searches' });

test.describe('pass246c · market Recent searches (real jar, writes stubbed)', () => {
  test('a box holding only invisible characters still shows Recent searches', async ({ page }) => {
    await useJar(page, ['boots', 'gloves']);
    await page.goto(`${JAR}/market`);
    const box = searchBox(page);
    await box.click({ timeout: 20_000 });
    await expect(recentList(page)).toBeVisible();
    await box.fill('ㅤㅤ');
    await expect(recentList(page)).toBeVisible();
    await expect(box).toHaveAttribute('aria-expanded', 'true');
    // The arrow keys still reach the list.
    await box.press('ArrowDown');
    await expect(recentList(page).getByRole('option', { name: 'boots', exact: true })).toHaveAttribute('aria-selected', 'true');
  });

  test('searches kept before cleaning show once, as the grid runs them', async ({ page }) => {
    await useJar(page, ['hat​', 'wizard  hat']);
    await page.goto(`${JAR}/market`);
    const box = searchBox(page);
    await box.click({ timeout: 20_000 });
    await box.fill('hat');
    await box.press('Enter');
    await box.fill('');
    const opts = recentList(page).getByRole('option');
    await expect(opts).toHaveCount(2);
    await expect(opts.nth(0)).toHaveAccessibleName('hat');
    await expect(opts.nth(1)).toHaveAccessibleName('wizard hat');
  });

  test('Clear all in another tab stays cleared after this tab\'s next search', async ({ page, context }) => {
    await useJar(page, ['boots', 'gloves']);
    await page.goto(`${JAR}/market`);
    const other = await context.newPage();
    await useJar(other, ['boots', 'gloves']);
    await other.goto(`${JAR}/market`);
    await searchBox(other).click({ timeout: 20_000 });
    await other.getByRole('button', { name: /^Clear all$/ }).click();
    await expect(recentList(other)).toHaveCount(0);

    await page.bringToFront();
    const box = searchBox(page);
    await box.click({ timeout: 20_000 });
    await box.fill('hats');
    await box.press('Enter');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('sb_recent_searches'))).toBe('["hats"]');
    await box.fill('');
    await expect(recentList(page).getByRole('option')).toHaveCount(1);
  });
});
