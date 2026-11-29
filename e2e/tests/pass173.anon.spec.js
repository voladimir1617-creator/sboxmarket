// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 173.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const slow = (body, ms = 800) => (r) => new Promise((ok) => setTimeout(ok, ms)).then(() => r.fulfill(json(body)));

async function signedIn(page) {
  await page.addInitScript(() => { window.confirm = () => true; });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
async function asAdmin(page) {
  await signedIn(page);
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
}

// Defect pass 173. Real-app tests take the server from JAR / E2E_BASE_URL and
// stub every write they could trigger; the rest stub the API as usual.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
const consent = (page) => page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
const devLogin = (page, id = 2) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

test.describe('Database rarity legend (real app)', () => {
  for (const vp of [{ width: 1500, height: 900 }, { width: 390, height: 844 }]) {
    test(`a legend filter picked under the table brings the new first rows into view at ${vp.width}px`, async ({ page }) => {
      await page.setViewportSize(vp);
      await consent(page);
      await page.goto(`${JAR}/db`);
      const meta = page.locator('.db-meta');
      await expect(meta).toBeVisible({ timeout: 20_000 });
      const legend = page.getByRole('group', { name: 'Rarity tier legend' });
      await legend.scrollIntoViewIfNeeded();
      await expect(meta).not.toBeInViewport();
      const standard = legend.getByRole('button', { name: 'Standard' });
      await standard.click();
      await expect(standard).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('.db-table tbody tr').first()).toContainText(/Standard/);
      await expect(meta).toBeInViewport();
    });
  }
});

test.describe('Account menu on a short laptop screen (real app)', () => {
  test('Logout can be reached at 1366x768', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await consent(page);
    await devLogin(page);
    await page.goto(`${JAR}/market`);
    const chip = page.locator('[aria-label^="User menu"]');
    await chip.click({ timeout: 20_000 });
    const menu = page.getByRole('menu', { name: 'Account menu' });
    await expect(menu).toBeVisible();
    await chip.press('End');
    const logout = menu.getByRole('menuitem', { name: /Logout/ });
    await expect(logout).toBeFocused();
    await expect(logout).toBeInViewport({ ratio: 1 });
  });
});

test.describe('Loadout view boxes follow the loadout on screen', () => {
  const LO = (id, name) => ({ loadout: { id, ownerUserId: ME.id, ownerName: ME.displayName, name, visibility: 'PUBLIC', totalValue: 0, favorites: 0 }, slots: [], currentTotal: 0 });
  const twoLoadouts = async (page) => {
    await consent(page);
    await signedIn(page);
    await page.route('**/api/loadouts/11', (r) => r.fulfill(json(LO(11, 'Beta build'))));
    await page.route('**/api/loadouts/10', (r) => r.fulfill(json(LO(10, 'Alpha build'))));
    await page.goto('/loadout/11');
    await expect(page.getByRole('heading', { name: 'Beta build' })).toBeVisible({ timeout: 20_000 });
    await page.evaluate(() => { history.pushState({}, '', '/loadout/10'); dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.getByRole('heading', { name: 'Alpha build' })).toBeVisible();
  };

  test('Back to another of your loadouts closes the rename box opened on the first', async ({ page }) => {
    await twoLoadouts(page);
    await page.getByRole('button', { name: /Rename/ }).click();
    await expect(page.getByRole('textbox', { name: 'New loadout name' })).toHaveValue('Alpha build');
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Beta build' })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'New loadout name' })).toHaveCount(0);
  });

  test('Back to another of your loadouts closes the slot picker opened on the first', async ({ page }) => {
    await twoLoadouts(page);
    await page.getByRole('button', { name: 'Add an item to the Hats slot' }).click();
    await page.getByRole('textbox', { name: 'Filter Hats items' }).fill('cap');
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Beta build' })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Filter Hats items' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add an item to the Hats slot' })).toBeVisible();
  });
});
