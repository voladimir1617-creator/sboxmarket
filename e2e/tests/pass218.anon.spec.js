// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 218: market search text with invisible characters, and the
// suggestion list across Back/Forward.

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
// In-app navigation, as a link does.
const go = (page, path) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate', { state: {} })); }, path);
const box = (page) => page.getByRole('combobox', { name: 'Search listings' });

test.describe('pass218 · market search text with invisible characters (real jar)', () => {
  test('a name pasted with a trailing zero-width space still finds the item and suggests it', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    await page.locator('.grid-card').first().waitFor({ timeout: 40_000 });
    await box(page).fill('Wizard Hat​');
    await expect(page.getByRole('option', { name: /Wizard Hat/ })).toBeVisible({ timeout: 8000 });
    await expect(page).toHaveURL(/[?&]q=Wizard(\+|%20)Hat(&|$)/);
    await expect(page.locator('.grid-card', { hasText: 'Wizard Hat' }).first()).toBeVisible();
    await expect(page.getByTestId('market-empty')).toHaveCount(0);
  });

  test('a search of only zero-width characters is no search: no blank chip, no q in the link', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    await page.locator('.grid-card').first().waitFor({ timeout: 40_000 });
    await box(page).fill('​​⁠');
    await page.waitForTimeout(800);
    await expect(page.getByRole('button', { name: /Remove search filter/ })).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&]q=/);
    await expect(page.getByTestId('market-empty')).toHaveCount(0);
  });
});

test.describe('pass218 · search suggestions across Back/Forward (real jar)', () => {
  test('a list open when the user went Back is not open, row highlighted, on coming Forward', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/faq`);
    await go(page, '/market');
    await page.locator('.grid-card').first().waitFor({ timeout: 40_000 });
    await box(page).click();
    await box(page).pressSequentially('wiz', { delay: 30 });
    await expect(page.getByRole('option', { name: /Wizard/ }).first()).toBeVisible({ timeout: 8000 });
    await box(page).press('ArrowDown');
    await expect(page).toHaveURL(/\/market\?q=wiz/);
    await page.goBack();
    await expect(page).toHaveURL(/\/faq$/);
    await page.goForward();
    await expect(page).toHaveURL(/\/market\?q=wiz/);
    await page.locator('.grid-card').first().waitFor({ timeout: 40_000 });
    await page.waitForTimeout(500);
    await expect(page.locator('#search-suggest-listbox')).toHaveCount(0);
    await expect(box(page)).toHaveAttribute('aria-expanded', 'false');
    // The box still opens its list when used again.
    await box(page).click();
    await expect(page.getByRole('option', { name: /Wizard/ }).first()).toBeVisible();
  });
});
