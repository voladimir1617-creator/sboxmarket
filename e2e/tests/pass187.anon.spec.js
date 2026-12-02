// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 187.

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

// Pass 187: the market filter chips and search box show what the grid
// actually runs, and Cancel on a new ticket or a new loadout drops the draft.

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

test.describe('pass187 · Market search suggestions follow the grid.s search text (real jar)', () => {
  test('"wizard  hat" with two spaces suggests Wizard Hat, as the grid finds it', async ({ page }) => {
    await useJar(page);
    const found = await (await page.request.get(`${JAR}/api/items?q=wizard%20hat`)).json();
    test.skip(!Array.isArray(found) || !found.some((i) => i.name === 'Wizard Hat'), 'needs the seeded Wizard Hat');
    await page.goto(`${JAR}/market`);
    const box = page.getByRole('combobox', { name: 'Search listings' });
    await box.fill('wizard  hat', { timeout: 20_000 });
    await expect(page.getByRole('listbox', { name: 'Search suggestions' }).getByRole('option', { name: /Wizard Hat/ })).toBeVisible();
  });

  test('Enter keeps "wizard  hat" in Recent searches as the search the grid ran', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    const box = page.getByRole('combobox', { name: 'Search listings' });
    await box.fill('wizard  hat', { timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Remove search filter "wizard hat"' })).toBeVisible();
    await box.press('Enter');
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('sb_recent_searches') || '[]')[0])).toBe('wizard hat');
  });
});

test.describe('pass187 · Cancel drops the draft it was typed in', () => {
  test('support: Cancel then New Ticket opens an empty form (real jar)', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
    // Only this user's ticket list is made up, so the page has its toggle button.
    await page.route(`${JAR}/api/support/tickets`, (r) => (r.request().method() === 'GET' ? r.fulfill(json([])) : r.fulfill(json({}))));
    await page.goto(`${JAR}/support`);
    await page.getByRole('button', { name: /New Ticket/ }).first().click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Ticket subject' }).fill('Pass187 cancelled');
    await page.getByRole('textbox', { name: 'Ticket message body' }).fill('Not sending this');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: /New Ticket/ }).first().click();
    await expect(page.getByRole('textbox', { name: 'Ticket subject' })).toHaveValue('');
    await expect(page.getByRole('textbox', { name: 'Ticket message body' })).toHaveValue('');
  });

  test('loadout: Cancel then + Create opens an empty name box', async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/loadouts/discover**', (r) => r.fulfill(json([])));
    await page.goto('/loadout');
    await page.getByRole('button', { name: '+ Create' }).click();
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await box.fill('Pass187 never made');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(box).toHaveCount(0);
    await page.getByRole('button', { name: '+ Create' }).click();
    await expect(box).toHaveValue('');
  });
});
