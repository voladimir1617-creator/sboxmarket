// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 219c: a sent support reply pushed the reply box under the
// phone's bottom bar, "Mark all read" counted only the 100 loaded rows,
// the missing-stall page said "Stall not found" as two headings, and a
// mistyped stall/item/page URL titled its tab in Title Case unlike its heading.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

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

test.describe('pass219c · Support on a phone (real jar, writes stubbed)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('Support: after Send the reply box is back in view, not under the bottom bar', async ({ page }) => {
    const ticket = { id: 41, subject: 'Item not showing', category: 'OTHER', status: 'WAITING_USER', createdAt: Date.now(), updatedAt: Date.now() };
    let msgs = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, author: i % 2 ? 'STAFF' : 'USER', authorName: i % 2 ? 'Clara' : 'carol', body: `Message ${i + 1}: the item still does not show in my inventory after the trade went through.`, createdAt: Date.now() }));
    await useJar(page, {
      read: (p) => (p === '/api/support/tickets' ? json([ticket])
        : p === '/api/support/tickets/41' ? json({ ticket, messages: msgs }) : null),
      write: (p) => {
        if (p === '/api/support/tickets/41/reply') msgs = msgs.concat({ id: msgs.length + 1, author: 'USER', authorName: 'carol', body: 'Here is the trade ID: 77. It was accepted an hour ago and still nothing.', createdAt: Date.now() });
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/support?ticket=41`);
    const box = page.getByRole('textbox', { name: 'Reply to support' });
    await box.fill('Here is the trade ID: 77. It was accepted an hour ago and still nothing.');
    const send = page.getByRole('button', { name: 'Send', exact: true });
    await send.click();
    await expect(page.getByRole('log', { name: 'Messages in ticket #41' })).toContainText('trade ID: 77', { timeout: 10_000 });
    await expect(box).toHaveValue('');
    await page.waitForTimeout(300);
    // Above the fixed bottom bar and below the top of the screen.
    const where = await box.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const bar = document.querySelector('.csfloat-mobile-nav');
      const floor = bar && bar.getClientRects().length ? bar.getBoundingClientRect().top : innerHeight;
      return { top: r.top, bottom: r.bottom, floor };
    });
    expect(where.top).toBeGreaterThanOrEqual(0);
    expect(where.bottom).toBeLessThanOrEqual(where.floor);
  });
});

test.describe('pass219c · Notifications and not-found pages (real jar, writes stubbed)', () => {
  test('Notifications: Mark all read counts every unread row, not only the 100 loaded', async ({ page }) => {
    const items = Array.from({ length: 100 }, (_, i) => ({ id: 900 + i, kind: 'SUPPORT_REPLY', title: `Staff replied ${i}`, body: 'Open the ticket to read it.', read: false, createdAt: Date.now() - i * 60_000, path: '/support' }));
    await useJar(page, { read: (p) => (p === '/api/notifications' ? json({ items, unread: 140 }) : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/notifications`);
    await expect(page.getByRole('heading', { name: /Notifications · 140 unread/ })).toBeVisible({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Mark all read' }).click();
    await expect(page.locator('.sale-toast').filter({ hasText: /Marked \d+ notifications read/ }).first()).toContainText('Marked 140 notifications read');
  });

  test('a stall id that does not exist says "Stall not found" as one heading', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/stall/987654321`);
    await expect(page).toHaveTitle(/Stall not found/, { timeout: 10_000 });
    await expect(page.getByText("This seller doesn't exist")).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Stall not found' })).toHaveCount(1);
  });

  test('a mistyped stall, item or page URL titles its tab like its heading', async ({ page }) => {
    await useJar(page);
    for (const [path, title] of [['/stall/abc', 'Stall not found'], ['/item/abc', 'Item not found'], ['/loadout/abc', 'Loadout not found'], ['/no-such-page', 'Page not found']]) {
      await page.goto(`${JAR}${path}`);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title, { timeout: 10_000 });
      await expect(page).toHaveTitle(new RegExp(`^(\\(\\d+\\) )?${title} · `));
    }
  });
});
