// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200, headers = undefined) => ({ status, contentType: 'application/json', body: JSON.stringify(body), headers });

// Defect pass 249d: the nav bell's dropdown. A row opened in a new tab whose
// mark-read failed said nothing (the row went read, then quietly came back
// unread); a Ctrl/Shift double click on a row opened two new tabs;
// Ctrl/Cmd/Shift+Enter on "View all notifications" replaced the page instead
// of opening a new tab as the rows do; and after a failed load the arrow keys
// from the bell reached nothing, not even Retry.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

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

// fail(n): what the n-th feed read answers (null = the rows); write(p): a
// notification write's answer (null = it lands).
async function bell(page, { fail = () => null, write = () => null } = {}) {
  const read = new Set();
  let feedReads = 0;
  const rows = () => ROWS.map((n) => (read.has(n.id) ? { ...n, read: true } : n));
  const unread = () => rows().filter((n) => !n.read).length;
  await useJar(page, {
    read: async (p) => {
      if (p === '/api/notifications/unread-count') return json({ unread: unread() });
      if (p === '/api/notifications') {
        const f = await fail(++feedReads);
        return f || json({ items: rows(), unread: unread() });
      }
      return null;
    },
    write: (p, req) => {
      if (!p.startsWith('/api/notifications')) return json({ ok: true });
      const f = write(p);
      if (f) return f;
      if (p === '/api/notifications/read-batch') {
        const ids = JSON.parse(req.postData() || '{}').ids || [];
        ids.forEach((id) => read.add(id));
        return json({ flipped: ids.length });
      }
      const m = p.match(/^\/api\/notifications\/(\d+)\/read$/);
      if (m) read.add(Number(m[1]));
      return json({ ok: true });
    },
  });
  await signIn(page, 3);
  await page.goto(`${JAR}/market`);
  const btn = page.locator('button[aria-controls="notif-dropdown-panel"]');
  await expect(btn).toHaveAttribute('aria-label', 'Notifications (1 unread)', { timeout: 20_000 });
  return btn;
}

test.describe('pass249d · nav bell dropdown (real jar, notifications and writes stubbed)', () => {
  test('a bell row opened in a new tab says when its mark-read failed', async ({ page }) => {
    const btn = await bell(page, {
      // The open's read-batch and the row's own mark-read both fail.
      write: (p) => (p === '/api/notifications/read-batch' || p === '/api/notifications/11/read'
        ? json({ error: 'Notifications are read-only right now.' }, 503)
        : null),
    });
    await btn.click();
    await page.getByRole('menuitem', { name: /New 5★ review/ }).click({ modifiers: ['Control'] });
    await expect.poll(() => page.evaluate(() => window.__opened)).toEqual([['/profile/reviews', '_blank']]);
    await expect(page.locator('.sale-toast').filter({ hasText: /Could not/ }))
      .toContainText('Could not mark "New 5★ review" read. Notifications are read-only right now.');
  });

  test('a Ctrl double click on a bell row opens one new tab, not two', async ({ page }) => {
    const btn = await bell(page);
    await btn.click();
    await page.getByRole('menuitem', { name: /New follower/ }).dblclick({ modifiers: ['Control'] });
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__opened)).toEqual([['/my-stall', '_blank']]);
  });

  test('Ctrl+Enter on View all notifications opens a new tab and leaves this page', async ({ page }) => {
    const btn = await bell(page);
    await btn.click();
    await expect(page.getByRole('menuitem', { name: /New follower/ })).toBeVisible();
    await btn.press('End');
    const all = page.getByRole('menuitem', { name: 'View all notifications' });
    await expect(all).toBeFocused();
    await all.press('Control+Enter');
    await expect.poll(() => page.evaluate(() => window.__opened)).toEqual([['/notifications', '_blank']]);
    await expect(page).toHaveURL(/\/market$/);
    await expect(page.locator('#notif-dropdown-panel')).toBeVisible();
  });

  test('after a failed load, the arrow keys from the bell reach Retry', async ({ page }) => {
    const btn = await bell(page, { fail: (n) => (n === 1 ? json({ error: 'boom' }, 500) : null) });
    await btn.click();
    await expect(page.getByText("Couldn't load notifications.")).toBeVisible();
    await btn.press('ArrowDown');
    await expect(page.getByRole('button', { name: 'Retry' })).toBeFocused();
  });
});
