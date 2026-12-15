// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 227: the support ticket thread and the nav bell's rows.
// A reply that posted but whose thread re-read failed was missing from the
// thread; a message with a blank author name read " · 2m ago"; the bell's
// rows gave only "3d ago" with no exact time to check.

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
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

const now = Date.now();
const TICKET = { id: 41, userId: 3, subject: 'Missing item', category: 'OTHER', status: 'WAITING_USER', createdAt: now - 3600_000, updatedAt: now - 600_000 };
const MSGS = [
  { id: 501, ticketId: 41, author: 'USER', authorName: 'PixelPusher', body: 'My item never showed up.', createdAt: now - 3600_000 },
  { id: 502, ticketId: 41, author: 'STAFF', authorName: 'Dana (CSR)', body: 'Which trade was it?', createdAt: now - 600_000 },
];
// The Support tab's list and the one ticket, stubbed over the real jar.
const ticketReads = (detail) => (p) => {
  if (p === '/api/support/tickets') return json([TICKET]);
  if (p === '/api/support/tickets/41') return detail();
  return null;
};

test.describe('pass227 · support ticket thread (real jar, ticket stubbed)', () => {
  test('a reply that posted stays in the thread when the re-read fails', async ({ page }) => {
    let reads = 0;
    await useJar(page, {
      read: ticketReads(() => (++reads === 1 ? json({ ticket: TICKET, messages: MSGS }) : json({ error: 'down' }, 500))),
      write: (p) => (p === '/api/support/tickets/41/reply'
        ? json({ id: 503, ticketId: 41, author: 'USER', authorName: 'PixelPusher', body: 'Trade #88, thanks', createdAt: Date.now() })
        : json({ ok: true })),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/support?ticket=41`);
    const thread = page.getByRole('log', { name: 'Messages in ticket #41' });
    await expect(thread).toContainText('Which trade was it?', { timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Reply to support' }).fill('Trade #88, thanks');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.locator('.sale-toast').filter({ hasText: 'Reply sent on ticket #41' }).first()).toBeVisible();
    // The box emptied, so the reply has to be on screen, not lost with the re-read.
    await expect(thread).toContainText('Trade #88, thanks');
    await expect(page.getByRole('textbox', { name: 'Reply to support' })).toHaveValue('');
  });

  test('a message with a blank author name is still labelled', async ({ page }) => {
    const msgs = [
      { ...MSGS[0], authorName: '​ ' },
      { ...MSGS[1], authorName: '' },
    ];
    await useJar(page, { read: ticketReads(() => json({ ticket: TICKET, messages: msgs })) });
    await signIn(page, 3);
    await page.goto(`${JAR}/support?ticket=41`);
    const heads = page.locator('.support-msg-head');
    await expect(heads).toHaveCount(2, { timeout: 20_000 });
    // Not " · 1h ago": the user's own message and staff's are named.
    await expect(heads.nth(0)).toHaveText(/^You · /);
    await expect(heads.nth(1)).toHaveText(/^Staff\s*STAFF · /);
  });
});

test.describe('pass227 · notification bell rows (real jar, rows stubbed)', () => {
  test('a row\'s "3d ago" gives the exact time on hover', async ({ page }) => {
    const at = now - 3 * 86400_000;
    await useJar(page, {
      read: (p) => {
        if (p === '/api/notifications/unread-count') return json({ unread: 1 });
        if (p === '/api/notifications') return json({ items: [{ id: 9001, kind: 'SUPPORT_REPLY', title: 'New reply on ticket #41', body: 'Missing item', read: false, createdAt: at, refId: 41, path: '/support?ticket=41' }], unread: 1 });
        return null;
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/`);
    await page.getByRole('button', { name: /^Notifications/ }).click({ timeout: 20_000 });
    const row = page.getByRole('menuitem', { name: /New reply on ticket #41/ });
    await expect(row).toContainText('3d ago');
    const time = row.locator('time');
    await expect(time).toHaveText('3d ago');
    const want = await page.evaluate((t) => [new Date(t).toISOString(), new Date(t).toLocaleString()], at);
    await expect(time).toHaveAttribute('datetime', want[0]);
    await expect(time).toHaveAttribute('title', want[1]);
  });
});
