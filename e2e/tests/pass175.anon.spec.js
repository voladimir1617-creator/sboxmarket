// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 175.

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


const base = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';

// Real-app tests never write: every POST/PUT/DELETE/PATCH is answered locally.
async function noWrites(page) {
  await page.route('**/*', (r) => (['POST', 'PUT', 'DELETE', 'PATCH'].includes(r.request().method()) ? r.fulfill(json({})) : r.fallback()));
}

test.describe('Loadout detail follows a sign-in from another tab', () => {
  test('the Favorite button reads the signed-in viewer\'s own state', async ({ page }) => {
    await noWrites(page);
    await page.goto(`${base}/loadout/1`);
    await expect(page.getByRole('heading', { name: /Cardboard Connoisseur/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: /Sign in to clone/ })).toBeVisible();
    // Seed user 1 has favourited loadout 1. Signing in elsewhere then coming
    // back to this tab is what the focus re-check picks up.
    await page.request.get(`${base}/api/auth/steam/dev-login?userId=1&next=/`);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByRole('button', { name: /Clone/ })).toBeVisible({ timeout: 15_000 });
    const fav = page.locator('.loadout-action-row button[aria-pressed]');
    await expect(fav).toHaveAttribute('aria-pressed', 'true');
    await expect(fav).toHaveText(/Favorited/);
  });
});

test.describe('Loadout slot picker filter', () => {
  test('a trailing space or a lone space in the filter still lists the items', async ({ page }) => {
    await noWrites(page);
    await page.request.get(`${base}/api/auth/steam/dev-login?userId=3&next=/`);
    // An empty loadout of user 3's own (the seed has none); the item pool is the real catalogue.
    await page.route('**/api/loadouts/7', (r) => r.fulfill(json({
      loadout: { id: 7, name: 'My Fit', ownerUserId: 3, ownerName: 'PixelPusher', visibility: 'PRIVATE', favorites: 0 },
      slots: [], favorited: false
    })));
    await page.goto(`${base}/loadout/7`);
    await page.getByRole('button', { name: 'Add an item to the Jackets slot' }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Filter Jackets items' });
    const picks = page.getByRole('button', { name: /^Add .+ to the Jackets slot \(/ });
    await expect(picks.first()).toBeVisible({ timeout: 15_000 });
    const all = await picks.count();
    await box.fill('coat ');
    await expect(page.getByRole('button', { name: /^Add Leather Coat to the Jackets slot \(/ })).toBeVisible();
    await box.fill(' ');
    await expect(picks).toHaveCount(all);
    await expect(page.getByText(/^No items match\.$/)).toHaveCount(0);
  });
});

test.describe('Stall reviews follow a sign-in from another tab', () => {
  test('the Helpful toggle shows the signed-in viewer\'s own vote', async ({ page }) => {
    let signed = false;
    await signedIn(page);
    await page.route('**/api/auth/steam/me', (r) => r.fulfill(signed ? json(ME) : json({ signedIn: false }, 401)));
    await page.route('**/api/listings/stall/9', (r) => r.fulfill(json({ seller: { id: 9, displayName: 'Vera' }, listings: [] })));
    await page.route('**/api/reviews/user/9', (r) => r.fulfill(json([
      { id: 50, stars: 5, comment: 'Quick trade', fromDisplayName: 'Dan', reviewerUserId: 20, sellerUserId: 9, helpfulCount: signed ? 3 : 2, viewerHasVoted: signed, createdAt: Date.now() - 3600_000 }
    ])));
    await page.goto('/stall/9');
    await expect(page.getByRole('button', { name: /^Helpful · 2 · review by Dan$/ })).toBeDisabled();
    signed = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const helpful = page.getByRole('button', { name: /^Helpful · \d+ · review by Dan$/ });
    await expect(helpful).toBeEnabled();
    await expect(helpful).toHaveAttribute('aria-pressed', 'true');
    await expect(helpful).toHaveAccessibleName(/^Helpful · 3 · /);
  });
});
