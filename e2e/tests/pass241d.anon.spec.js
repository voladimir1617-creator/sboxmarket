// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 241d: "?" pressed inside the Sort list, the currency picker or
// the account menu. That menu closes as focus moves into the shortcuts panel,
// and closing the panel (Escape, Close, a click outside) then had nowhere to
// hand focus back and dropped it on <body>. It now lands on the button that
// opened the menu.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page) {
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
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    return r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

async function openMarket(page) {
  await useJar(page);
  await page.goto(`${JAR}/market`);
  await expect(page.locator('.search-input')).toBeVisible({ timeout: 20_000 });
}
// "?" from where focus is now, then the panel closes the given way.
async function shortcutsOverAndOut(page, close) {
  await page.keyboard.press('?');
  const panel = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Close' })).toBeFocused();
  await close(panel);
  await expect(panel).toHaveCount(0);
}

test.describe('pass241d · shortcuts panel opened from inside a menu (real jar, writes stubbed)', () => {
  test('"?" in the Sort list: Escape out of the shortcuts lands on the Sort button', async ({ page }) => {
    await openMarket(page);
    const chip = page.getByRole('button', { name: 'Sort listings' });
    await chip.focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('.sort-picker-panel [role="option"]:focus')).toHaveCount(1);
    await shortcutsOverAndOut(page, () => page.keyboard.press('Escape'));
    await expect(chip).toBeFocused();
  });

  test('"?" in the currency picker: Close on the shortcuts lands on the currency button', async ({ page }) => {
    await openMarket(page);
    const chip = page.locator('.nav-picker-chip').first();
    await chip.click();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('.nav-picker-panel [role="option"]:focus')).toHaveCount(1);
    await shortcutsOverAndOut(page, (panel) => panel.getByRole('button', { name: 'Close' }).press('Enter'));
    await expect(chip).toBeFocused();
  });

  test('"?" in the account menu: Escape out of the shortcuts lands on the account button', async ({ page }) => {
    await signIn(page, 3);
    await openMarket(page);
    const chip = page.locator('[aria-controls="user-menu-panel"]');
    await chip.click();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#user-menu-panel [role="menuitem"]:focus')).toHaveCount(1);
    await shortcutsOverAndOut(page, () => page.keyboard.press('Escape'));
    await expect(chip).toBeFocused();
    // Escape went to the shortcuts alone: still on the market.
    await expect(page).toHaveURL(/\/market/);
  });
});
