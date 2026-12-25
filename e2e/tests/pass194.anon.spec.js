// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 194.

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


// Pass 194: market Sort picker. The arrow keys from the chip land on the
// sort in use instead of the top of the list, and the chip (whose name is
// always "Sort listings") tells a screen reader which sort is in use,
// including after Back from an item.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed so no server data changes.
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
    if (req.method() !== 'GET') return r.fulfill(json({}));
    return r.fallback();
  });
}

test.describe('pass194 · market Sort picker (real jar)', () => {
  test('ArrowDown from the chip lands on the sort in use', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market?sort=views`);
    const chip = page.getByRole('button', { name: 'Sort listings' });
    await expect(chip).toContainText('Most viewed', { timeout: 20_000 });
    await chip.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    // It used to jump to "Price: High to Low", the top of the list.
    await expect(page.getByRole('option', { name: /Most viewed/ })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('option', { name: /Fewest listings/ })).toBeFocused();
  });

  test('the chip tells a screen reader the sort in use, also after Back from an item', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    const chip = page.getByRole('button', { name: 'Sort listings' });
    await expect(page.locator('.grid-card-link').first()).toBeVisible({ timeout: 20_000 });
    await chip.click();
    await page.getByRole('option', { name: /Most viewed/ }).click();
    await expect(page).toHaveURL(/sort=views/);
    await expect(chip).toHaveAccessibleDescription('Most viewed');
    await page.locator('.grid-card-link').first().click();
    await expect(page).toHaveURL(/\/item\//);
    await page.goBack();
    await expect(page).toHaveURL(/\/market\?sort=views/);
    await expect(chip).toHaveAccessibleDescription('Most viewed');
  });
});
