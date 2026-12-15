// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200, headers = undefined) => ({ status, contentType: 'application/json', body: JSON.stringify(body), headers });

// Defect pass 231c: the nav bell's dropdown. A failed Mark all read said only
// "try again" (a rate-limited press then failed again); a Ctrl/Cmd/Shift-click
// on a row replaced the page instead of opening a new tab, as the
// Notifications page rows do; "View all notifications" on /notifications
// dropped focus on <body>; a reopen after a failed load showed the old
// "Couldn't load" while the new read was out; and Retry showed the rows
// without clearing them from the badge as a normal open does.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Real jar for reads; the notification reads and every write are stubbed, so no server data changes.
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
];

// fail(n): what the n-th feed read answers (null = the rows).
async function bell(page, { fail = () => null, write = () => json({ ok: true }), start = '/market' } = {}) {
  const writes = [];
  const read = new Set();
  let feedReads = 0;
  const rows = () => ROWS.map((n) => (read.has(n.id) ? { ...n, read: true } : n));
  const unread = () => rows().filter((n) => !n.read).length;
  await useJar(page, {
    read: async (p) => {
      if (p === '/api/notifications/unread-count') return json({ unread: unread() });
      if (p === '/api/notifications') {
        const n = ++feedReads;
        const f = await fail(n);
        return f || json({ items: rows(), unread: unread() });
      }
      return null;
    },
    write: (p, req) => {
      if (p.startsWith('/api/notifications')) {
        writes.push(req.method() + ' ' + p);
        if (p === '/api/notifications/read-batch') {
          const ids = JSON.parse(req.postData() || '{}').ids || [];
          ids.forEach((id) => read.add(id));
          return json({ flipped: ids.length });
        }
        const m = p.match(/^\/api\/notifications\/(\d+)\/read$/);
        if (m) read.add(Number(m[1]));
        return write(p, req);
      }
      return json({ ok: true });
    },
  });
  await signIn(page, 3);
  await page.goto(`${JAR}${start}`);
  const btn = page.locator('button[aria-controls="notif-dropdown-panel"]');
  await expect(btn).toHaveAttribute('aria-label', 'Notifications (1 unread)', { timeout: 20_000 });
  return { btn, writes };
}

test.describe('pass231c · nav bell dropdown (real jar, notifications and writes stubbed)', () => {
  test('a rate-limited Mark all read in the bell says how long to wait, not "try again"', async ({ page }) => {
    const { btn } = await bell(page, {
      write: (p) => (p === '/api/notifications/read-all'
        ? json({ code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' }, 429, { 'Retry-After': '30' })
        : json({ ok: true })),
    });
    await btn.click();
    await page.locator('#notif-dropdown-panel').getByRole('button', { name: /^Mark/ }).click();
    await expect(page.locator('.sale-toast').filter({ hasText: /Could not/ }))
      .toContainText('Could not mark all notifications read. Too many requests. Please slow down. Try again in 30s.');
  });

  test('Ctrl-click on a bell row opens it in a new tab and leaves this page', async ({ page }) => {
    const { btn } = await bell(page);
    await btn.click();
    await page.getByRole('menuitem', { name: /New follower/ }).click({ modifiers: ['Control'] });
    await expect.poll(() => page.evaluate(() => window.__opened)).toEqual([['/my-stall', '_blank']]);
    await expect(page).toHaveURL(/\/market$/);
  });

  test('View all notifications on /notifications hands focus back to the bell', async ({ page }) => {
    const { btn } = await bell(page, { start: '/notifications' });
    await btn.click();
    await expect(page.getByRole('menuitem', { name: /New follower/ })).toBeVisible();
    await btn.press('End');
    const all = page.getByRole('menuitem', { name: 'View all notifications' });
    await expect(all).toBeFocused();
    await all.press('Enter');
    await expect(page.locator('#notif-dropdown-panel')).toHaveCount(0);
    await expect(btn).toBeFocused();
  });

  test('reopening the bell after a failed load says Loading, not the old error', async ({ page }) => {
    const { btn } = await bell(page, {
      fail: async (n) => {
        if (n === 1) return json({ error: 'boom' }, 500);
        await later(2500);
        return null;
      },
    });
    await btn.click();
    await expect(page.getByText("Couldn't load notifications.")).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#notif-dropdown-panel')).toHaveCount(0);
    await btn.click();
    await expect(page.locator('#notif-dropdown-panel')).toContainText('Loading…', { timeout: 1500 });
    await expect(page.locator('#notif-dropdown-panel [role="alert"]')).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: /New follower/ })).toBeVisible();
  });

  test('Retry after a failed load clears the rows it shows from the badge, as an open does', async ({ page }) => {
    const { btn, writes } = await bell(page, { fail: (n) => (n === 1 ? json({ error: 'boom' }, 500) : null) });
    await btn.click();
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByRole('menuitem', { name: /New 5★ review/ })).toBeVisible();
    await expect.poll(() => writes).toContain('POST /api/notifications/read-batch');
    await expect(btn).toHaveAttribute('aria-label', 'Notifications');
  });
});
