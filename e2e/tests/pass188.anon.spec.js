// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 188.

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

// Pass 188: in-page searches treat a double space as one, Notifications'
// first load no longer draws "· 0" chips and doubled stand-ins, and a second
// email category ticked while the first saves is kept.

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

test.describe('pass188 · a double space searches as one (real jar)', () => {
  test('Database: "wizard  hat" lists Wizard Hat, as "wizard hat" does', async ({ page }) => {
    await useJar(page);
    const one = await (await page.request.get(`${JAR}/api/database?q=wizard%20hat&limit=30`)).json();
    test.skip(!Array.isArray(one?.items) || !one.items.some((i) => i.name === 'Wizard Hat'), 'needs the seeded Wizard Hat');
    await page.goto(`${JAR}/db`);
    const box = page.getByRole('searchbox', { name: 'Search items in catalogue' });
    await box.fill('wizard  hat', { timeout: 20_000 });
    // The whole catalogue shows until the search runs: wait for its count.
    await expect(page.locator('.db-meta')).toHaveText(new RegExp(`^${one.total} results? `));
    await expect(page.getByRole('link', { name: /^Open Wizard Hat detail/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No items match your filters' })).toHaveCount(0);
  });

  test('Loadout Discover: "plague  doctor" finds the Plague Doctor loadout', async ({ page }) => {
    await useJar(page);
    const one = await (await page.request.get(`${JAR}/api/loadouts/discover?search=plague%20doctor`)).json();
    test.skip(!Array.isArray(one) || !one.some((l) => l.name === 'Plague Doctor'), 'needs the seeded Plague Doctor loadout');
    await page.goto(`${JAR}/loadout`);
    const box = page.getByRole('textbox', { name: 'Search public loadouts' });
    await box.fill('plague  doctor', { timeout: 20_000 });
    // Every public loadout shows until the search runs: wait for the one match.
    await expect(page.getByRole('link', { name: /^Open loadout / })).toHaveCount(one.length);
    await expect(page.getByRole('link', { name: /^Open loadout Plague Doctor/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: /No loadouts match/ })).toHaveCount(0);
  });
});

test.describe('pass188 · a double space searches as one (Help and FAQ)', () => {
  test('Help Center: "trade  url" lists the trade URL questions', async ({ page }) => {
    await signedIn(page);
    await page.goto('/help');
    const box = page.getByRole('searchbox', { name: 'Search frequently asked questions' });
    await box.fill('trade  url');
    await expect(page.getByRole('heading', { name: /No FAQs match/ })).toHaveCount(0);
    await expect(page.locator('.help-faq-q').first()).toBeVisible();
  });

  test('FAQ: "steam  trade" keeps "How do I buy something?"', async ({ page }) => {
    await signedIn(page);
    await page.goto('/faq');
    const box = page.getByRole('textbox', { name: 'Search FAQ' });
    await box.fill('steam  trade');
    await expect(page.getByRole('heading', { name: 'How do I buy something?' })).toBeVisible();
    await expect(page.getByRole('heading', { name: /No FAQs match/ })).toHaveCount(0);
  });
});

test.describe('pass188 · Notifications first load from a filtered link', () => {
  test('?kind=trades&find= draws no "· 0" chips and no second search box while it loads', async ({ page }) => {
    await signedIn(page);
    let release;
    const gate = new Promise((ok) => { release = ok; });
    const items = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1, kind: i < 3 ? 'TRADE_OPENED' : 'SYSTEM', title: 'Note ' + i, body: 'b', read: false, createdAt: Date.now() - i * 1000,
    }));
    await page.route('**/api/notifications', async (r) => { await gate; await r.fulfill(json({ items, unread: 6 })); });
    await page.goto('/notifications?kind=trades&find=Note');
    const skeleton = page.getByTestId('notifications-skeleton');
    await expect(skeleton).toBeVisible();
    const types = page.getByRole('group', { name: 'Notification type' });
    await expect(types.getByRole('button', { name: 'Trades', exact: true })).toBeEnabled();
    await expect(types.getByRole('button', { name: /· 0$/ })).toHaveCount(0);
    // Stand-ins only for controls not already on the page.
    await expect(skeleton.locator('.skeleton-thumb[style*="height: 36px"]')).toHaveCount(0);
    await expect(skeleton.locator('.skeleton-thumb[style*="height: 32px"]')).toHaveCount(0);
    release();
    await expect(types.getByRole('button', { name: 'Trades · 3' })).toHaveAttribute('aria-pressed', 'true');
  });
});

test.describe('pass188 · Email categories keep a second tick made while the first saves', () => {
  test('ticking Auction activity while Trade activity saves mutes both', async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/profile/me', (r) => r.fulfill(json({ user: { id: 3, displayName: 'carol', emailNotificationsEnabled: true, email: 'c@x.com', emailVerified: true } })));
    const puts = [];
    let release;
    const gate = new Promise((ok) => { release = ok; });
    await page.route('**/api/profile/email-mutes', async (r) => {
      if (r.request().method() === 'GET') return r.fulfill(json({ available: ['TRADES', 'AUCTIONS'], muted: [] }));
      puts.push(JSON.parse(r.request().postData() || '{}').muted);
      await gate;
      return r.fulfill(json({ muted: puts[puts.length - 1] }));
    });
    await page.goto('/profile/personal');
    const trades = page.getByRole('checkbox', { name: 'Trade activity' });
    const auctions = page.getByRole('checkbox', { name: 'Auction activity' });
    await trades.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await trades.click();
    await expect.poll(() => puts.length).toBe(1);
    // A separate press (keyboard), made before the first save answers.
    await auctions.focus();
    await page.keyboard.press('Space');
    await expect(trades).not.toBeChecked();
    await expect(auctions).not.toBeChecked();
    release();
    await expect.poll(() => puts.length).toBe(2);
    expect([...puts[1]].sort()).toEqual(['AUCTIONS', 'TRADES']);
    await expect(auctions).not.toBeChecked();
    await expect(trades).not.toBeChecked();
  });
});
