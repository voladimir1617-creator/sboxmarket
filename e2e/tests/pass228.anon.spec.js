// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200, headers = undefined) => ({ status, contentType: 'application/json', body: JSON.stringify(body), headers });

// Defect pass 228: the Notifications page's per-row and Mark all read writes.
// A failed Mark all read, Delete or Mark as unread said only "try again" (a
// rate-limited press then failed again) and did not say which row failed; and
// a Ctrl/Cmd/Shift-click or Ctrl+Enter on a row replaced the page instead of
// opening the notification in a new tab, as the item and loadout rows do.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; the feed and every write are stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
    // Record new-tab opens instead of loading a second page.
    window.__opened = [];
    window.open = (u, t) => { window.__opened.push([String(u), String(t)]); return null; };
  });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(await write(u.pathname, req));
    const body = await read(u.pathname, req, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

const now = Date.now();
const ROWS = [
  { id: 11, kind: 'REVIEW_RECEIVED', title: 'New 5★ review', body: 'From bob', read: false, createdAt: now - 1000, path: '/profile/reviews' },
  { id: 12, kind: 'SELLER_FOLLOWED', title: 'New follower', body: 'dave follows you', read: true, createdAt: now - 2000, path: '/my-stall' },
  { id: 13, kind: 'SUPPORT_REPLY', title: 'Support replied', body: 'Ticket #4', read: true, createdAt: now - 3000, path: '/support' },
  { id: 14, kind: 'REVIEW_RECEIVED', title: 'New 4★ review', body: 'From erin', read: false, createdAt: now - 4000, path: '/profile/reviews' },
];
const LIMITED = () => json({ code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' }, 429, { 'Retry-After': '30' });

async function openFeed(page, write) {
  const writes = [];
  const read = new Set();
  const rows = () => ROWS.map((n) => (read.has(n.id) ? { ...n, read: true } : n));
  await useJar(page, {
    read: (p) => (p === '/api/notifications' ? json({ items: rows(), unread: rows().filter((n) => !n.read).length }) : null),
    write: (p, req) => {
      if (p.startsWith('/api/notifications')) {
        writes.push(req.method() + ' ' + p);
        const m = p.match(/^\/api\/notifications\/(\d+)\/read$/);
        if (m) read.add(Number(m[1]));
        return write(p, req);
      }
      return json({ ok: true });
    },
  });
  await signIn(page, 3);
  await page.goto(`${JAR}/notifications`);
  await expect(page.getByRole('button', { name: /Open notification: New 5★ review/ })).toBeVisible({ timeout: 20_000 });
  return writes;
}

test.describe('pass228 · Notifications row and bulk actions (real jar, feed and writes stubbed)', () => {
  test('a rate-limited Mark all read says how long to wait, not "try again"', async ({ page }) => {
    await openFeed(page, (p) => (p === '/api/notifications/read-all' ? LIMITED() : json({ ok: true })));
    await page.getByRole('button', { name: 'Mark all read' }).click();
    await expect(page.locator('.sale-toast').filter({ hasText: /Could not/ }))
      .toContainText('Could not mark all notifications read. Too many requests. Please slow down. Try again in 30s.');
  });

  test('a failed Delete names the row and the server reason', async ({ page }) => {
    await openFeed(page, (p) => (p === '/api/notifications/12' ? LIMITED() : json({ ok: true })));
    await page.getByRole('button', { name: /^Delete this notification: New follower/ }).click();
    await expect(page.locator('.sale-toast').filter({ hasText: /Could not/ }))
      .toContainText('Could not delete "New follower". Too many requests. Please slow down. Try again in 30s.');
    // The row is still there, with focus on its Delete button.
    await expect(page.getByRole('button', { name: /^Delete this notification: New follower/ })).toBeFocused();
  });

  test('a failed Mark as unread names the row and the server reason', async ({ page }) => {
    await openFeed(page, (p) => (p === '/api/notifications/13/unread'
      ? json({ error: 'Server error (ref 7f3a).' }, 500) : json({ ok: true })));
    await page.getByRole('button', { name: /^Mark as unread: Support replied/ }).click();
    await expect(page.locator('.sale-toast').filter({ hasText: /Could not/ }))
      .toContainText('Could not mark "Support replied" unread. Server error (ref 7f3a).');
  });

  test('Ctrl-click on a row opens it in a new tab and keeps the list', async ({ page }) => {
    const writes = await openFeed(page, () => json({ ok: true }));
    await page.getByRole('button', { name: /Open notification: New 5★ review/ }).click({ modifiers: ['Control'] });
    await expect.poll(() => page.evaluate(() => window.__opened)).toEqual([['/profile/reviews', '_blank']]);
    await expect(page).toHaveURL(/\/notifications(\?|$)/);
    // It is marked read like a plain open, and the row says so.
    await expect.poll(() => writes).toContain('POST /api/notifications/11/read');
    await expect(page.getByRole('button', { name: /^Open notification: New 5★ review/ })).toBeVisible();
  });

  test('Ctrl+Enter on a row opens it in a new tab from the keyboard', async ({ page }) => {
    await openFeed(page, () => json({ ok: true }));
    await page.getByRole('button', { name: /Open notification: Support replied/ }).focus();
    await page.keyboard.press('Control+Enter');
    await expect.poll(() => page.evaluate(() => window.__opened)).toEqual([['/support', '_blank']]);
    await expect(page).toHaveURL(/\/notifications(\?|$)/);
    // Plain Enter still opens it here.
    await page.getByRole('button', { name: /Open notification: Support replied/ }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/support/);
  });
});
