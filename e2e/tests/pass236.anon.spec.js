// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 236: the Notifications page's filters and grouping. Clearing the
// search box or picking the All type chip under a short list took the box or
// the chips away with focus in them; a search under Unread said "No
// notifications match" while read rows matched; day headings from an older
// year had no year; and a row opened in a new tab under Unread left focus on
// the page when it went read and left the list.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; the feed and every write are stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
    // Record new-tab opens instead of loading a second page.
    window.open = () => null;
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
  { id: 14, kind: 'REVIEW_RECEIVED', title: 'New 4★ review', body: 'From erin', read: false, createdAt: now - 4000, path: '/profile/reviews' },
];

async function openFeed(page, query = '', rows = ROWS) {
  // A stubbed mark-read is what the next feed read reports.
  const read = new Set();
  const feed = () => rows.map((n) => (read.has(n.id) ? { ...n, read: true } : n));
  await useJar(page, {
    read: (p) => (p === '/api/notifications' ? json({ items: feed(), unread: feed().filter((n) => !n.read).length }) : null),
    write: (p) => {
      const m = p.match(/^\/api\/notifications\/(\d+)\/read$/);
      if (m) read.add(Number(m[1]));
      return json({ ok: true });
    },
  });
  await signIn(page, 3);
  await page.goto(`${JAR}/notifications${query}`);
}

test.describe('pass236 · Notifications filters and grouping (real jar, feed and writes stubbed)', () => {
  test('clearing the search box on a short list keeps the box and focus in it', async ({ page }) => {
    await openFeed(page, '?find=review');
    const box = page.getByRole('textbox', { name: 'Search notifications' });
    await expect(page.getByRole('button', { name: /Open notification: New 5★ review/ })).toBeVisible({ timeout: 20_000 });
    await box.fill('');
    await expect(page.getByRole('button', { name: /Open notification: New follower/ })).toBeVisible();
    await expect(box).toBeVisible();
    await expect(box).toBeFocused();
  });

  test('picking the All type chip on a short list keeps the chips and focus on All', async ({ page }) => {
    await openFeed(page, '?kind=other');
    const types = page.getByRole('group', { name: 'Notification type' });
    await expect(page.getByRole('button', { name: /Open notification: New 5★ review/ })).toBeVisible({ timeout: 20_000 });
    await types.getByRole('button', { name: /^All/ }).click();
    await expect(page).toHaveURL(/\/notifications$/);
    await expect(types.getByRole('button', { name: /^All/ })).toBeFocused();
  });

  test('a search under Unread says it searched the unread rows', async ({ page }) => {
    await openFeed(page, '?show=unread&find=follower');
    await expect(page.getByRole('heading', { level: 2, name: /^No unread notifications match "follower"/ })).toBeVisible({ timeout: 20_000 });
  });

  test('a day heading from an older year names the year', async ({ page }) => {
    const year = new Date().getFullYear() - 1;
    const old = new Date(year, 11, 20, 12, 0, 0).getTime();
    await openFeed(page, '', [...ROWS, { id: 15, kind: 'SUPPORT_REPLY', title: 'Support replied', body: 'Ticket #4', read: true, createdAt: old, path: '/support' }]);
    await expect(page.getByRole('button', { name: /Open notification: Support replied/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.notif-feed-day').last()).toContainText(String(year));
  });

  test('Ctrl+Enter on a row under Unread hands focus to the next row as it leaves', async ({ page }) => {
    await openFeed(page, '?show=unread');
    const first = page.getByRole('button', { name: /Open notification: New 5★ review/ });
    await expect(first).toBeVisible({ timeout: 20_000 });
    await first.focus();
    await page.keyboard.press('Control+Enter');
    await expect(first).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Open notification: New 4★ review/ })).toBeFocused();
  });
});
