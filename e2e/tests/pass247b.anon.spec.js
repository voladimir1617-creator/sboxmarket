// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 247b: the keyboard shortcuts and the global search shortcut.
// "/" on a page with no search box swallowed the key (Firefox quick find),
// Escape out of the market search after "/" or Ctrl+K dropped focus to the
// page top, the "g" and "v" shortcuts were dead with Caps Lock on, and the
// panel said Ctrl+K focuses "search" though off the Market it opens the Market.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { write = () => json({ ok: true }) } = {}) {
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
    return r.fallback();
  });
}

// Press Escape until focus leaves the market search (the first press may
// only close its suggestion list).
async function escapeSearch(page) {
  const search = page.locator('.search-input');
  for (let i = 0; i < 3; i++) {
    if (!(await search.evaluate((el) => el === document.activeElement))) return;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
  }
}

test.describe('pass247b · keyboard shortcuts and the search shortcut (real jar, writes stubbed)', () => {
  test('"/" on a page with no search box is left to the browser', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/settings`);
    await expect(page.locator('#main')).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(500);
    await expect(page.locator('#main input[type="search"], #main input[aria-label^="Search"], .search-input')).toHaveCount(0);
    await page.evaluate(() => {
      window.__slash = null;
      window.addEventListener('keydown', (e) => { if (e.key === '/') window.__slash = e.defaultPrevented; });
    });
    await page.locator('body').press('/');
    expect(await page.evaluate(() => window.__slash)).toBe(false);
  });

  test('Escape out of the market search after "/" goes back to the focused card', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    const card = page.locator('.grid-card-link').nth(3);
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.focus();
    await page.keyboard.press('/');
    await expect(page.locator('.search-input')).toBeFocused();
    await escapeSearch(page);
    await expect(card).toBeFocused();
  });

  test('Escape out of the market search after Ctrl+K and typing goes back to the focused card', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    const card = page.locator('.grid-card-link').nth(2);
    await expect(card).toBeVisible({ timeout: 20_000 });
    const href = await card.getAttribute('href');
    await card.focus();
    await page.keyboard.press('Control+k');
    await expect(page.locator('.search-input')).toBeFocused();
    await page.keyboard.type('q');
    await escapeSearch(page);
    await expect(page.locator('.search-input')).toHaveValue('');
    await expect(page.locator(`.grid-card-link[href="${href}"]`)).toBeFocused();
  });

  test('"g d" and "v" still work with Caps Lock on', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    await expect(page.locator('.grid-card-link').first()).toBeVisible({ timeout: 20_000 });
    // Caps Lock: the keys arrive as capitals with no Shift held.
    await page.locator('body').press('V');
    await expect(page.locator('.listing-table')).toBeVisible();
    await page.locator('body').press('V');
    await expect(page.locator('.grid-card-link').first()).toBeVisible();
    await page.keyboard.press('G');
    await page.keyboard.press('D');
    await expect(page).toHaveURL(/\/db(\?|$)/);
  });

  test('the panel says Ctrl+K opens the Market search, which it does from another page', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    await expect(page.getByRole('searchbox', { name: 'Search items in catalogue' })).toBeVisible({ timeout: 20_000 });
    await page.locator('body').press('?');
    const row = page.getByRole('dialog', { name: 'Keyboard Shortcuts' }).locator('.shortcut-row', { hasText: 'Ctrl+K' });
    await expect(row).toContainText('Market');
    await page.keyboard.press('Control+k');
    await expect(page).toHaveURL(/\/market/);
    await expect(page.locator('.search-input')).toBeFocused();
  });
});
