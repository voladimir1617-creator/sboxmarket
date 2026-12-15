// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 226b: the Database page's category / rarity / sort links, its
// place on coming Back, and its empty-state wording.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); localStorage.removeItem('sb_db_listed_only'); } catch (_) {}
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
// The Database scrolls inside its page panel on a desktop, the window on a phone.
const dbScroll = (page) => page.evaluate(() => {
  const panel = document.querySelector('.modal-backdrop');
  const layout = document.querySelector('.layout');
  return Math.max(panel ? panel.scrollTop : 0, layout ? layout.scrollTop : 0, window.scrollY || 0);
});

test.describe('pass226b · Database filters and place (real jar, writes stubbed)', () => {
  test('a /db link with lower-case category, rarity and sort opens on them, as a market link does', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db?category=hats&rarity=limited&sort=PRICE_ASC`);
    await expect(page.locator('.db-meta')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByLabel('Filter catalogue by category')).toHaveValue('Hats');
    await expect(page.getByLabel('Filter catalogue by rarity')).toHaveValue('Limited');
    await expect(page.getByLabel('Sort catalogue by')).toHaveValue('price_asc');
    // The link's filters stay in the address, so a refresh shows the same list.
    await expect(page).toHaveURL(/category=Hats/);
    await expect(page).toHaveURL(/rarity=Limited/);
  });

  test('Back to the Database after leaving by the nav keeps the place it was left at, not an earlier item pick', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    const row = page.locator('a.db-name').nth(20);
    await row.scrollIntoViewIfNeeded({ timeout: 20_000 });
    expect(await dbScroll(page)).toBeGreaterThan(300);
    await row.click();
    await page.waitForURL(/\/item\//);
    await page.goBack();
    await expect.poll(() => dbScroll(page)).toBeGreaterThan(300);
    // Back to the top of the list, then leave by the nav.
    await page.getByLabel('Search items in catalogue').scrollIntoViewIfNeeded();
    await page.mouse.wheel(0, -5000);
    await expect.poll(() => dbScroll(page)).toBeLessThan(200);
    await page.waitForTimeout(400);
    await page.locator('nav a[href="/market"]').first().click();
    await page.waitForURL(/\/market/);
    await page.goBack();
    await expect(page.locator('a.db-name').nth(20)).toBeAttached({ timeout: 20_000 });
    await page.waitForTimeout(600);
    expect(await dbScroll(page)).toBeLessThan(200);
  });

  test('a category and rarity with no items: the empty state names just those two', async ({ page }) => {
    await useJar(page, { read: (p) => (p === '/api/database' ? json({ items: [], total: 0, indexed: 39 }) : null) });
    await page.goto(`${JAR}/db?category=Gloves&rarity=Off-Market`);
    await expect(page.getByRole('heading', { name: 'No items match your filters' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.empty-state-sub')).toHaveText('Try clearing the category or rarity to broaden the view.');
  });
});
