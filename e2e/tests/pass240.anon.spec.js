// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200, headers = undefined) => ({ status, contentType: 'application/json', body: JSON.stringify(body), headers });

// Defect pass 240: the Notifications page's per-row open. A Ctrl/Shift double
// click, or a held Ctrl+Enter, opened the notification in several new tabs;
// and a mark-read that failed on a row opened in a new tab was silent: the row
// went read, then came back unread on the reload with nothing said.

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
];

async function openFeed(page, write) {
  const writes = [];
  const read = new Set();
  const rows = () => ROWS.map((n) => (read.has(n.id) ? { ...n, read: true } : n));
  await useJar(page, {
    read: (p) => (p === '/api/notifications' ? json({ items: rows(), unread: rows().filter((n) => !n.read).length }) : null),
    write: async (p, req) => {
      if (p.startsWith('/api/notifications')) {
        writes.push(req.method() + ' ' + p);
        const res = await write(p, req);
        const m = p.match(/^\/api\/notifications\/(\d+)\/read$/);
        if (m && res.status < 300) read.add(Number(m[1]));
        return res;
      }
      return json({ ok: true });
    },
  });
  await signIn(page, 3);
  await page.goto(`${JAR}/notifications`);
  await expect(page.getByRole('button', { name: /Open notification: New 5★ review/ })).toBeVisible({ timeout: 20_000 });
  return writes;
}

test.describe('pass240 · Notifications row open (real jar, feed and writes stubbed)', () => {
  test('a Ctrl double-click on a row opens one new tab, not two', async ({ page }) => {
    await openFeed(page, () => json({ ok: true }));
    await page.getByRole('button', { name: /Open notification: Support replied/ }).dblclick({ modifiers: ['Control'] });
    await expect.poll(() => page.evaluate(() => window.__opened.length)).toBeGreaterThan(0);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__opened)).toEqual([['/support', '_blank']]);
    await expect(page).toHaveURL(/\/notifications(\?|$)/);
  });

  test('a held Ctrl+Enter on a row opens one new tab, not one per key repeat', async ({ page }) => {
    await openFeed(page, () => json({ ok: true }));
    await page.getByRole('button', { name: /Open notification: Support replied/ }).focus();
    await page.keyboard.down('Control');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await page.keyboard.up('Control');
    await expect.poll(() => page.evaluate(() => window.__opened.length)).toBeGreaterThan(0);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__opened)).toEqual([['/support', '_blank']]);
  });

  test('a failed mark-read on a row opened in a new tab names the row and the reason', async ({ page }) => {
    await openFeed(page, (p) => (p === '/api/notifications/11/read'
      ? json({ code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' }, 429, { 'Retry-After': '30' })
      : json({ ok: true })));
    await page.getByRole('button', { name: /Open notification: New 5★ review/ }).click({ modifiers: ['Control'] });
    await expect.poll(() => page.evaluate(() => window.__opened)).toEqual([['/profile/reviews', '_blank']]);
    await expect(page.locator('.sale-toast').filter({ hasText: /Could not/ }))
      .toContainText('Could not mark "New 5★ review" read. Too many requests. Please slow down. Try again in 30s.');
    // The reload shows it unread again, which the toast now explains.
    await expect(page.getByRole('button', { name: /^Unread\. Open notification: New 5★ review/ })).toBeVisible();
  });

  test('a mark-read that fails offline on a new-tab open says to check the connection', async ({ page }) => {
    await openFeed(page, (p) => (p === '/api/notifications/11/read' ? null : json({ ok: true })));
    await page.route(`${JAR}/api/notifications/11/read`, (r) => r.abort('internetdisconnected'));
    await page.getByRole('button', { name: /Open notification: New 5★ review/ }).focus();
    await page.keyboard.press('Shift+Enter');
    await expect.poll(() => page.evaluate(() => window.__opened)).toEqual([['/profile/reviews', '_blank']]);
    await expect(page.locator('.sale-toast').filter({ hasText: /Could not/ }))
      .toContainText('Could not mark "New 5★ review" read. Check your connection and try again.');
  });
});
