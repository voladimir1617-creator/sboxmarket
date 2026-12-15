// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 233b: the item page's Recently viewed strip.
// - An item taken out of the catalogue since it was viewed kept its card in
//   the strip on every item page; the card only ever led to "Item not found".
// - Back from a Recently viewed card left focus on <body>, so a keyboard user
//   started over from the top of the page instead of at the card they opened.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page) {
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
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    return r.fallback();
  });
}
// Seed the Recently viewed list once per tab (newest first).
async function seedRecent(page, rows) {
  await page.addInitScript((list) => {
    try {
      if (sessionStorage.getItem('seeded233b')) return;
      sessionStorage.setItem('seeded233b', '1');
      const now = Date.now();
      localStorage.setItem('sb_recently_viewed', JSON.stringify(list.map((r, i) => ({ category: 'Hats', ...r, viewedAt: now - i }))));
    } catch (_) {}
  }, rows);
}

test.describe('pass233b · item page Recently viewed strip (real jar, writes stubbed)', () => {
  test('an item gone from the catalogue leaves the strip without being opened first', async ({ page }) => {
    await useJar(page);
    await seedRecent(page, [{ id: 987655, name: 'Retired Test Cap' }]
      .concat([2, 3, 4, 5].map((id) => ({ id, name: 'Seen item ' + id }))));
    await page.goto(`${JAR}/item/1`);
    const rail = page.locator('section.recently-viewed');
    await expect(rail).toBeVisible({ timeout: 20_000 });
    await expect(rail.locator('a[href="/item/2"]')).toBeVisible();
    await expect(rail.locator('a[href="/item/987655"]')).toHaveCount(0, { timeout: 10_000 });
    // ...and it stays out of the remembered list, the cards that exist stay.
    const ids = await page.evaluate(() => JSON.parse(localStorage.getItem('sb_recently_viewed') || '[]').map((r) => r.id));
    expect(ids).not.toContain(987655);
    expect(ids).toEqual(expect.arrayContaining([1, 2, 3, 4, 5]));
  });

  test('Back from a Recently viewed card focuses that card', async ({ page }) => {
    await useJar(page);
    await seedRecent(page, [2, 3, 4, 5, 6].map((id) => ({ id, name: 'Seen item ' + id })));
    await page.goto(`${JAR}/item/1`);
    const card = page.locator('section.recently-viewed a[href="/item/4"]');
    await card.click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/item\/4$/);
    await expect(page.locator('section.recently-viewed a[href="/item/1"]')).toBeVisible({ timeout: 20_000 });
    await page.goBack();
    await expect(page).toHaveURL(/\/item\/1$/);
    await expect(page.locator('section.recently-viewed a[href="/item/4"]')).toBeFocused({ timeout: 15_000 });
    // Back keeps the reader's place: the strip is on screen.
    await expect(page.locator('section.recently-viewed a[href="/item/4"]')).toBeInViewport();
  });
});
