// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 231: the Support tickets list. Focus after "← Tickets" when the
// list refresh fails, a bell link to an open ticket switching the list to
// All, and the Updated column's exact time.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const boom = () => json({ code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' }, 500);

// Real jar for every other read; every write is stubbed, so no server data changes.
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
// In-app navigation, as a bell row's link does.
const go = (page, path) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate', { state: {} })); }, path);

const now = Date.now();
const TICKETS = [
  { id: 45, subject: 'Payment stuck', category: 'ACCOUNT', status: 'WAITING_USER', createdAt: now - 9e6, updatedAt: now - 60_000 },
  { id: 44, subject: 'Chart is blank', category: 'BUG', status: 'WAITING_STAFF', createdAt: now - 9e6, updatedAt: now - 120_000 },
  { id: 43, subject: 'Old question', category: 'OTHER', status: 'RESOLVED', createdAt: now - 9e9, updatedAt: now - 40 * 86_400_000 },
];
// The ticket list and threads are stubbed; `listFails()` makes list reads fail.
function ticketReads(listFails = () => false) {
  return (p) => {
    if (p === '/api/support/tickets') return listFails() ? boom() : json(TICKETS);
    const m = p.match(/^\/api\/support\/tickets\/(\d+)$/);
    const t = m && TICKETS.find((x) => x.id === Number(m[1]));
    if (t) return json({ ticket: t, messages: [{ id: t.id * 10, author: 'USER', authorName: 'carol', body: 'About ' + t.subject, createdAt: now - 60_000 }] });
    return null;
  };
}

test.describe('pass231 · Support tickets list (real jar, tickets stubbed, writes stubbed)', () => {
  test('"← Tickets" whose list refresh fails puts focus on Retry, not the page', async ({ page }) => {
    let fail = false;
    await useJar(page, { read: ticketReads(() => fail) });
    await signIn(page, 3);
    await page.goto(`${JAR}/support`);
    const row = page.getByRole('button', { name: /^Open ticket #44/ });
    await row.focus({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: /#44 · Chart is blank/ })).toBeFocused();
    fail = true;
    await page.getByRole('button', { name: '← Tickets' }).click();
    await expect(page.getByText('Could not load your support tickets.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' })).toBeFocused();
  });

  test('a bell link to an open ticket keeps the Open filter; a resolved one still shows All', async ({ page }) => {
    await useJar(page, { read: ticketReads() });
    await signIn(page, 3);
    await page.goto(`${JAR}/support`);
    await expect(page.getByRole('button', { name: /^Open ticket #45/ })).toBeVisible({ timeout: 20_000 });
    await go(page, '/support?ticket=45');
    await expect(page.getByRole('heading', { name: /#45 · Payment stuck/ })).toBeVisible();
    await page.getByRole('button', { name: '← Tickets' }).click();
    await expect(page.getByRole('button', { name: /^Open ticket #45/ })).toBeFocused();
    await expect(page.getByRole('button', { name: /^Open · \d+/ })).toHaveAttribute('aria-pressed', 'true');
    expect(new URL(page.url()).search).not.toContain('status=');
    await go(page, '/support?ticket=43');
    await expect(page.getByRole('heading', { name: /#43 · Old question/ })).toBeVisible();
    await page.getByRole('button', { name: '← Tickets' }).click();
    await expect(page.getByRole('button', { name: /^All · \d+/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: /^Open ticket #43/ })).toBeFocused();
  });

  test('the Updated column gives the exact time, as the thread messages do', async ({ page }) => {
    await useJar(page, { read: ticketReads() });
    await signIn(page, 3);
    await page.goto(`${JAR}/support?status=all`);
    const cell = page.getByRole('button', { name: /^Open ticket #43/ }).locator('td[data-label="Updated"] time');
    await expect(cell).toHaveText('40d ago', { timeout: 20_000 });
    await expect(cell).toHaveAttribute('datetime', new Date(TICKETS[2].updatedAt).toISOString());
    await expect(cell).toHaveAttribute('title', /^Updated .*\d/);
  });
});
