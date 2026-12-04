// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 196.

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


// Pass 196: closing the phone filter drawer by tapping outside it left
// keyboard focus on <body> (Escape already handed it to the Filters
// button); and on the Notifications page, deleting the last row of the
// selected type dimmed and disabled that type's chip while it still
// filtered the list.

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

test.describe('pass196 · phone filter drawer (real jar)', () => {
  test('tapping outside the open drawer hands focus to the Filters button', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await useJar(page);
    await page.goto(`${JAR}/market`);
    const fab = page.getByRole('button', { name: 'Open filters' });
    await fab.click();
    await page.getByRole('radio', { name: /Limited/ }).click();
    await expect(page.getByRole('radio', { name: /Limited/ })).toBeFocused();
    // Above the drawer sheet: only the backdrop is there.
    await page.mouse.click(200, 90);
    await expect(fab).toHaveAttribute('aria-expanded', 'false');
    await expect(fab).toBeFocused();
  });
});

test.describe('pass196 · Notifications type filter after a delete', () => {
  test('the selected type chip stays usable once its last row is deleted', async ({ page }) => {
    await signedIn(page);
    const now = Date.now();
    let items = [
      { id: 1, kind: 'TRADE_OPENED', title: 'Trade opened', body: 'Wizard Hat', read: true, createdAt: now - 1000 },
      { id: 2, kind: 'OFFER_RECEIVED', title: 'Offer in', body: 'b', read: true, createdAt: now - 2000 },
      { id: 3, kind: 'OFFER_RECEIVED', title: 'Offer two', body: 'c', read: false, createdAt: now - 3000 },
      { id: 4, kind: 'SUPPORT_REPLY', title: 'Support', body: 'd', read: true, createdAt: now - 4000 },
      { id: 5, kind: 'SUPPORT_REPLY', title: 'Support two', body: 'e', read: true, createdAt: now - 5000 },
    ];
    await page.route('**/api/notifications**', (r) => {
      const req = r.request();
      if (req.method() === 'DELETE') {
        const id = Number(new URL(req.url()).pathname.split('/').pop());
        items = items.filter((n) => n.id !== id);
        return r.fulfill(json({ ok: true }));
      }
      return r.fulfill(json({ items, unread: items.filter((n) => !n.read).length }));
    });
    await page.goto('/notifications?kind=trades');
    const types = page.getByRole('group', { name: 'Notification type' });
    await expect(types.getByRole('button', { name: 'Trades · 1' })).toHaveAttribute('aria-pressed', 'true', { timeout: 20_000 });
    await page.getByRole('button', { name: /^Delete this notification: Trade opened/ }).click();
    await expect(page.getByRole('heading', { name: /No trades notifications/ })).toBeVisible();
    const trades = types.getByRole('button', { name: 'Trades · 0' });
    await expect(trades).toHaveAttribute('aria-pressed', 'true');
    await expect(trades).toBeEnabled();
    // Other empty types still grey out.
    await expect(types.getByRole('button', { name: 'Auctions · 0' })).toBeDisabled();
  });
});
