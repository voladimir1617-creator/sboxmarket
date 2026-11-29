// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 176.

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


// Defect pass 176. Both tests run against the real app (the jar), signed in
// with the dev login; only the reads the scenario needs are answered locally.

const base = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';

// Real-app tests never write: every POST/PUT/DELETE/PATCH is answered locally.
async function noWrites(page) {
  await page.route('**/*', (r) => (['POST', 'PUT', 'DELETE', 'PATCH'].includes(r.request().method()) ? r.fulfill(json({})) : r.fallback()));
}

test.describe('Notifications page day headings', () => {
  test.use({ timezoneId: 'UTC' });
  test('a page left open past midnight moves today\'s rows under Yesterday', async ({ page }) => {
    const late = Date.UTC(2026, 10, 20, 23, 58, 0);
    await page.clock.install({ time: late });
    await noWrites(page);
    await page.request.get(`${base}/api/auth/steam/dev-login?userId=2&next=/`);
    await page.route('**/api/notifications**', (r) => (r.request().method() === 'GET'
      ? r.fulfill(json({ items: [{ id: 901, kind: 'WELCOME', title: 'Welcome to the market', body: 'Say hi', read: true, createdAt: late - 60_000 }], unread: 0 }))
      : r.fallback()));
    await page.goto(`${base}/notifications`);
    const day = page.locator('.notif-feed-day');
    await expect(day).toHaveText('Today', { timeout: 20_000 });
    // Five minutes later it is the next day; any repaint of the page (here a
    // storage event, as a Settings change in another tab sends) must re-label it.
    await page.clock.runFor(5 * 60_000);
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: null })));
    await expect(page.getByRole('heading', { name: 'Yesterday', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Today', level: 2 })).toHaveCount(0);
  });
});

test.describe('Loadout not found', () => {
  test('Browse public loadouts leaves the dead /loadout/:id address and title', async ({ page }) => {
    await noWrites(page);
    await page.request.get(`${base}/api/auth/steam/dev-login?userId=2&next=/`);
    // The server swaps a missing id for the lowest public loadout; with no
    // public loadouts left it answers notFound, which is the panel under test.
    await page.route('**/api/loadouts/999999', (r) => r.fulfill(json({ notFound: true })));
    await page.route('**/api/loadouts/discover**', (r) => r.fulfill(json([])));
    await page.goto(`${base}/loadout/999999`);
    await expect(page.getByRole('heading', { name: 'Loadout not found', level: 2 })).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveTitle(/Loadout not found/);
    await page.getByRole('button', { name: 'Browse public loadouts' }).click();
    await expect(page.getByRole('tab', { name: /Discover/ })).toBeFocused();
    await expect(page).toHaveURL(/\/loadout$/);
    await expect(page).not.toHaveTitle(/not found/i);
    // A reload stays on Discover instead of reopening the dead loadout.
    await page.reload();
    await expect(page.getByRole('tab', { name: /Discover/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('heading', { name: 'Loadout not found' })).toHaveCount(0);
  });
});
