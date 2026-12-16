// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 245c: the Notifications page's counts, filters and failed reads.
//  · Under a mute, a feed of 100 read rows said "0+ unread" although the
//    server's unread count said none were left unloaded.
//  · A reload that failed right after Delete swapped the list for the error
//    panel and left focus on the page instead of on its Retry.
//  · Escape in the search box did nothing; the Help Center and FAQ boxes clear.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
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
    if (req.method() !== 'GET') return r.fulfill(await write(u.pathname, req));
    const body = await read(u.pathname, req, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const rows = (n, read) => Array.from({ length: n }, (_, i) => ({
  id: 7000 + i, kind: 'SUPPORT_REPLY', title: `Staff replied ${i}`, body: 'Open the ticket to read it.',
  read, createdAt: Date.now() - i * 60_000, path: '/support',
}));

test.describe('pass245c · Notifications counts, failed reads and search keys (real jar, writes stubbed)', () => {
  test('a muted feed of 100 read rows says 0 unread, not "0+"', async ({ page }) => {
    await page.addInitScript(() => { try { localStorage.setItem('sb_mute_kinds', '["WALLET"]'); } catch (_) {} });
    const items = rows(100, true);
    await useJar(page, { read: (p) => (p === '/api/notifications' ? json({ items, unread: 0 }) : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/notifications`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notifications · 0 unread', { timeout: 15_000 });
    await expect(page.getByRole('group', { name: 'Read status' }).getByRole('button', { name: /^Unread/ })).toHaveText(/^Unread\s*0$/);
  });

  test('Delete whose reload fails puts focus on Retry, not the page', async ({ page }) => {
    let reads = 0;
    const items = rows(3, true);
    await useJar(page, {
      read: (p) => (p === '/api/notifications' ? (reads++ === 0 ? json({ items, unread: 0 }) : json({ error: 'down' }, 503)) : null),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/notifications`);
    const del = page.getByRole('button', { name: /^Delete this notification: Staff replied 1\b/ });
    await del.focus({ timeout: 15_000 });
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: "Couldn't load notifications" })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' })).toBeFocused();
  });

  test('Escape in the search box clears the search', async ({ page }) => {
    const items = rows(8, true);
    await useJar(page, { read: (p) => (p === '/api/notifications' ? json({ items, unread: 0 }) : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/notifications`);
    const box = page.getByRole('textbox', { name: 'Search notifications' });
    await box.fill('replied 3', { timeout: 15_000 });
    await expect(page.getByRole('button', { name: /^Open notification:/ })).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(box).toHaveValue('');
    await expect(box).toBeFocused();
    await expect(page.getByRole('button', { name: /^Open notification:/ })).toHaveCount(8);
    await expect(page).toHaveURL(/\/notifications$/);
  });
});
