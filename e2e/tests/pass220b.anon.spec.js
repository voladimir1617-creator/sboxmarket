// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 220b: Help Center, FAQ and Notifications searches with a
// zero-width character pasted in, and the Support link while a ticket is open.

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
// In-app navigation, as a link does (the account menu's Support, the footer's).
const go = (page, path) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate', { state: {} })); }, path);
const ZW = '​';

test.describe('pass220b · searches with a zero-width character pasted in (real jar)', () => {
  test('Help Center: a term pasted with a trailing zero-width space still finds its question', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    const box = page.getByLabel('Search frequently asked questions');
    await box.fill('withdrawals' + ZW);
    await expect(page.getByRole('button', { name: /How do withdrawals work\?/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: /No FAQs match/ })).toHaveCount(0);
  });

  test('FAQ: a term pasted with a trailing zero-width space still finds its question', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/faq`);
    const box = page.getByLabel('Search FAQ');
    await box.fill('withdrawals' + ZW);
    await expect(page.getByRole('heading', { name: 'How do withdrawals work?' })).toBeVisible();
    await expect(page.getByRole('heading', { name: /No FAQs match/ })).toHaveCount(0);
  });

  test('Notifications: a title pasted with a trailing zero-width space still finds its row', async ({ page }) => {
    const now = Date.now();
    const kinds = ['TRADE_ACCEPTED', 'OFFER_RECEIVED', 'SUPPORT_REPLY', 'LISTING_MATCH', 'DEPOSIT_COMPLETE', 'AUCTION_WON', 'SELLER_FOLLOWED'];
    const items = kinds.map((kind, i) => ({
      id: 9100 + i, kind, title: i === 2 ? 'New reply on ticket #77' : 'Row ' + kind,
      body: 'Body ' + i, read: i % 2 === 0, createdAt: now - i * 60_000, path: null, refId: i,
    }));
    await useJar(page, {
      read: (p) => (p === '/api/notifications' ? json({ items, unread: 3 }) : null),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/notifications`);
    const box = page.getByLabel('Search notifications');
    await box.fill('reply on ticket' + ZW);
    await expect(page.getByRole('button', { name: /Open notification: New reply on ticket #77/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: /No notifications match/ })).toHaveCount(0);
  });
});

test.describe('pass220b · the Support link while Support is open (real jar, tickets stubbed)', () => {
  test('Support link from an open ticket goes back to the list, and follows a bare /support filter', async ({ page }) => {
    const now = Date.now();
    const tickets = [
      { id: 9711, subject: 'Trade stuck after the timer', category: 'TRADE', status: 'WAITING_USER', updatedAt: now - 60_000, createdAt: now - 86_400_000 },
      { id: 9709, subject: 'Old question', category: 'OTHER', status: 'RESOLVED', updatedAt: now - 3 * 86_400_000, createdAt: now - 4 * 86_400_000 },
    ];
    await useJar(page, {
      read: (p) => {
        if (p === '/api/support/tickets') return json(tickets);
        const m = p.match(/^\/api\/support\/tickets\/(\d+)$/);
        if (m) return json({ ticket: tickets.find((t) => String(t.id) === m[1]), messages: [{ id: 1, author: 'USER', authorName: 'carol', body: 'hello', createdAt: now }] });
        return null;
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/support`);
    await page.locator('tr[data-ticket-id="9711"]').click({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: '← Tickets' })).toBeVisible();
    // The account menu's Support link: the thread used to stay on screen.
    await go(page, '/support');
    await expect(page.getByRole('button', { name: '← Tickets' })).toHaveCount(0);
    await expect(page.locator('tr[data-ticket-id="9711"]')).toBeVisible();
    // The Resolved filter, then the link again: the list follows the bare URL.
    await page.getByRole('button', { name: /^Resolved · 1$/ }).click();
    await expect(page).toHaveURL(/status=resolved/);
    await go(page, '/support');
    await expect(page.getByRole('button', { name: /^Open · 1$/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('tr[data-ticket-id="9711"]')).toBeVisible();
  });
});
