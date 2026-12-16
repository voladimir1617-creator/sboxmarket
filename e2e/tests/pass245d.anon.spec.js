// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 245d: Database rows. Dragging across a row to copy its text
// opened the item, and a middle-click on a row (Ctrl-click's twin) did
// nothing at all.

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
async function openDb(page) {
  await useJar(page);
  await page.goto(`${JAR}/db`);
  await expect(page.locator('.db-table a.db-name').first()).toBeVisible({ timeout: 20_000 });
  return page.locator('.db-table tbody tr.db-row').nth(1);
}

test.describe('pass245d · Database rows (real jar, writes stubbed)', () => {
  test('a drag across a row selects its text instead of opening the item; a plain click still opens it', async ({ page }) => {
    const row = await openDb(page);
    const from = await row.locator('td').nth(3).boundingBox();
    const to = await row.locator('td').nth(5).boundingBox();
    if (!from || !to) throw new Error('row cells not laid out');
    await page.mouse.move(from.x + 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width - 2, to.y + to.height / 2, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    expect(new URL(page.url()).pathname).toBe('/db');
    expect((await page.evaluate(() => String(getSelection()))).trim()).not.toBe('');
    // A plain click on the row still opens the item.
    const href = await row.locator('a.db-name').getAttribute('href');
    await row.locator('td').nth(4).click();
    await expect(page).toHaveURL(new RegExp(href + '$'));
  });

  test('a middle-click on a row opens the item in a new tab and leaves the list in place', async ({ page }) => {
    const row = await openDb(page);
    const href = await row.locator('a.db-name').getAttribute('href');
    const tab = page.context().waitForEvent('page', { timeout: 4000 }).catch(() => null);
    await row.locator('td').nth(4).click({ button: 'middle' });
    const opened = await tab;
    expect(opened, 'no new tab opened').not.toBeNull();
    if (!opened) return;
    await opened.waitForURL((u) => u.pathname === href, { timeout: 8000 });
    await opened.close();
    expect(new URL(page.url()).pathname).toBe('/db');
  });
});
