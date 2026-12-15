// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 238c: the Support tickets list. A Ctrl/Cmd/Shift-click or
// Ctrl+Enter on a ticket row replaced the list with the thread instead of
// opening the ticket in a new tab, as Database, loadout and notification rows
// do; and a Retry that failed again left focus on the tab bar, so pressing
// Enter once more could not try again.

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
const TICKETS = [
  { id: 45, subject: 'Payment stuck', category: 'ACCOUNT', status: 'WAITING_USER', createdAt: now - 9e6, updatedAt: now - 60_000 },
  { id: 44, subject: 'Chart is blank', category: 'BUG', status: 'WAITING_STAFF', createdAt: now - 9e6, updatedAt: now - 120_000 },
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

test.describe('pass238c · Support tickets list (real jar, tickets stubbed, writes stubbed)', () => {
  test('Ctrl-click on a ticket row opens it in a new tab and keeps the list', async ({ page }) => {
    await useJar(page, { read: ticketReads() });
    await signIn(page, 3);
    await page.goto(`${JAR}/support`);
    await page.getByRole('button', { name: /^Open ticket #44/ }).click({ modifiers: ['Control'], timeout: 20_000 });
    await expect.poll(() => page.evaluate(() => window.__opened)).toEqual([['/support?ticket=44', '_blank']]);
    await expect(page.getByRole('heading', { name: /#44 · Chart is blank/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Open ticket #45/ })).toBeVisible();
  });

  test('Ctrl+Enter on a ticket row opens it in a new tab; plain Enter still opens it here', async ({ page }) => {
    await useJar(page, { read: ticketReads() });
    await signIn(page, 3);
    await page.goto(`${JAR}/support`);
    const row = page.getByRole('button', { name: /^Open ticket #45/ });
    await row.focus({ timeout: 20_000 });
    await page.keyboard.press('Control+Enter');
    await expect.poll(() => page.evaluate(() => window.__opened)).toEqual([['/support?ticket=45', '_blank']]);
    await expect(row).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: /#45 · Payment stuck/ })).toBeFocused();
  });

  test('a Retry that fails again keeps focus on Retry', async ({ page }) => {
    await useJar(page, { read: ticketReads(() => true) });
    await signIn(page, 3);
    await page.goto(`${JAR}/support`);
    const retry = page.getByRole('button', { name: 'Retry' });
    await retry.focus({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    await expect(page.getByText('Could not load your support tickets.')).toBeVisible();
    await expect(retry).toBeFocused();
    // And once more: Enter on it tries again rather than landing on the tab bar.
    await page.keyboard.press('Enter');
    await expect(page.getByText('Could not load your support tickets.')).toBeVisible();
    await expect(retry).toBeFocused();
  });
});
