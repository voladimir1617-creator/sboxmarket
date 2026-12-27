// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 243c: the support New Ticket form.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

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
async function openNewTicket(page) {
  await page.goto(`${JAR}/profile/support`);
  await page.getByRole('button', { name: '+ New Ticket' }).first().click({ timeout: 20_000 });
  await expect(page.getByLabel('Ticket subject')).toBeFocused();
}

test.describe('pass243c · support New Ticket (real jar, writes stubbed)', () => {
  test('text typed while the ticket is submitting is not silently dropped from it', async ({ page }) => {
    let posted = null;
    await useJar(page, {
      write: async (p, req) => {
        if (p !== '/api/support/tickets') return json({ ok: true });
        posted = req.postDataJSON();
        await later(2500);
        return json({ error: 'Support is busy', code: 'UNAVAILABLE' }, 503);
      },
    });
    await signIn(page, 3);
    await openNewTicket(page);
    await page.getByLabel('Ticket subject').fill('Wrong item');
    const body = page.getByLabel('Ticket message body');
    await body.fill('First line');
    await page.getByRole('button', { name: 'Submit Ticket' }).click();
    await expect(page.getByRole('button', { name: 'Submitting…' })).toBeVisible();
    await body.focus();
    await page.keyboard.press('End');
    await page.keyboard.type(' plus more');
    // The message on screen is the one being filed.
    await expect(body).toHaveValue('First line');
    await expect.poll(() => posted?.body).toBe('First line');
    // Once the server answers the form can be edited again.
    await expect(page.getByRole('button', { name: 'Submit Ticket' })).toBeVisible({ timeout: 8000 });
    await body.press('End');
    await page.keyboard.type(' plus more');
    await expect(body).toHaveValue('First line plus more');
  });

  test('a ticket kept for this tab does not open on another account', async ({ page }) => {
    await useJar(page);
    await signIn(page, 3);
    await openNewTicket(page);
    await page.getByLabel('Ticket subject').fill('Carol private issue');
    await page.getByLabel('Ticket message body').fill('My email is carol@example.com');
    // Signed in as someone else in the same tab.
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/support`);
    await expect(page.getByRole('button', { name: '+ New Ticket' }).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByLabel('Ticket message body')).toHaveCount(0);
    // Back as the account that typed it: the draft is still there.
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/support`);
    await expect(page.getByLabel('Ticket message body')).toHaveValue('My email is carol@example.com', { timeout: 20_000 });
  });

  test('a reply kept for this tab does not open on another account', async ({ page }) => {
    let who = 3;
    const ticket = { id: 4301, subject: 'Carol thread', category: 'OTHER', status: 'WAITING_USER', updatedAt: Date.now() };
    await useJar(page, {
      read: (p) => {
        if (p === '/api/support/tickets') return json(who === 3 ? [ticket] : []);
        if (p === '/api/support/tickets/4301') {
          return who === 3
            ? json({ ticket, messages: [{ id: 1, author: 'USER', authorName: 'carol', body: 'Hi', createdAt: Date.now() }] })
            : json({ error: 'SupportTicket not found', code: 'NOT_FOUND' }, 404);
        }
        return null;
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/support`);
    await page.locator('tr[data-ticket-id="4301"]').click({ timeout: 20_000 });
    await page.getByLabel('Reply to support').fill('my card ends 4242');
    who = 2;
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/support`);
    await expect(page.getByText('No support tickets yet')).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(500);
    await expect(page.locator('.sale-toast', { hasText: '#4301' })).toHaveCount(0);
  });

  test('the form does not ask for screenshots it has no way to attach', async ({ page }) => {
    await useJar(page);
    await signIn(page, 3);
    await openNewTicket(page);
    const form = page.locator('.buyorder-form');
    await expect(form).toContainText('links to screenshots');
    await expect(form.locator('input[type="file"]')).toHaveCount(0);
  });
});
