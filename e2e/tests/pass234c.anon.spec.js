// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 234c: the Support New Ticket form. A subject or message the
// server finds empty once it strips tags left nothing marked and focus on
// Submit; a ticket still sending when the tab was left and reopened came
// back as a live form that filed the same ticket twice.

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
    const body = await read(u.pathname, req);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const noTickets = (p) => (p === '/api/support/tickets' ? json([]) : null);

async function openForm(page) {
  await signIn(page, 3);
  await page.goto(`${JAR}/support`);
  await page.getByRole('button', { name: '+ New Ticket' }).first().click({ timeout: 20_000 });
}

test.describe('pass234c · Support New Ticket (real jar, writes stubbed)', () => {
  test('a subject the server finds empty is marked and focused', async ({ page }) => {
    await useJar(page, {
      read: noTickets,
      write: (p) => (p === '/api/support/tickets'
        ? json({ code: 'INVALID_SUBJECT', message: 'Subject is required' }, 400) : json({ ok: true })),
    });
    await openForm(page);
    const subject = page.getByRole('textbox', { name: 'Ticket subject' });
    const body = page.getByRole('textbox', { name: 'Ticket message body' });
    await subject.fill('<Trade 55>');
    await body.fill('My trade is stuck');
    await page.getByRole('button', { name: 'Submit Ticket' }).click();
    await expect(page.locator('.sale-toast').first()).toContainText(/Subject is required/);
    await expect(subject).toHaveAttribute('aria-invalid', 'true');
    await expect(subject).toBeFocused();
    await expect(body).not.toHaveAttribute('aria-invalid', 'true');
    // Typing a new subject clears the mark, as for a blank one.
    await subject.fill('Trade 55');
    await expect(subject).not.toHaveAttribute('aria-invalid', 'true');
  });

  test('a message the server finds empty is marked and focused', async ({ page }) => {
    await useJar(page, {
      read: noTickets,
      write: (p) => (p === '/api/support/tickets'
        ? json({ code: 'INVALID_BODY', message: 'Message body is required' }, 400) : json({ ok: true })),
    });
    await openForm(page);
    const subject = page.getByRole('textbox', { name: 'Ticket subject' });
    const body = page.getByRole('textbox', { name: 'Ticket message body' });
    await subject.fill('Trade stuck');
    await body.fill('<br>');
    await page.getByRole('button', { name: 'Submit Ticket' }).click();
    await expect(page.locator('.sale-toast').first()).toContainText(/Message body is required/);
    await expect(body).toHaveAttribute('aria-invalid', 'true');
    await expect(body).toBeFocused();
    await expect(subject).not.toHaveAttribute('aria-invalid', 'true');
  });

  test('a ticket still sending when the tab is left and reopened is filed once and closes the form', async ({ page }) => {
    let filed = false;
    const posts = [];
    const ticket = { id: 9234, subject: 'Hat never arrived', category: 'TRADE', status: 'WAITING_STAFF', createdAt: Date.now(), updatedAt: Date.now() };
    await useJar(page, {
      read: (p) => (p === '/api/support/tickets' ? json(filed ? [ticket] : []) : null),
      write: async (p) => {
        if (p !== '/api/support/tickets') return json({ ok: true });
        posts.push(p);
        await later(2500);
        filed = true;
        return json(ticket);
      },
    });
    await openForm(page);
    await page.getByRole('textbox', { name: 'Ticket subject' }).fill('Hat never arrived');
    await page.getByRole('textbox', { name: 'Ticket message body' }).fill('Trade 55 never showed up.');
    await page.getByRole('button', { name: 'Submit Ticket' }).click();
    await page.getByRole('tab', { name: 'Personal Info' }).click();
    await expect(page).toHaveURL(/\/profile\/personal/);
    await page.goBack();
    await expect(page.getByRole('textbox', { name: 'Ticket subject' })).toHaveValue('Hat never arrived');
    // Pressed again while the first one is still out (force: it is aria-disabled
    // once fixed, which Playwright would wait on): it must not file a second ticket.
    await page.getByRole('button', { name: /Submit Ticket|Submitting/ }).click({ force: true });
    await expect(page.locator(`tr[data-ticket-id="${ticket.id}"]`)).toBeVisible({ timeout: 8000 });
    await expect(page.getByRole('textbox', { name: 'Ticket subject' })).toHaveCount(0);
    await expect(page.locator(`tr[data-ticket-id="${ticket.id}"]`)).toBeFocused();
    await later(500);
    expect(posts).toHaveLength(1);
  });
});
