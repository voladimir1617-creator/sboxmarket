// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 237c: the support ticket thread.
// - A reply, Mark Resolved or Reopen refused because the ticket changed
//   elsewhere (staff closed it, the idle sweep, another tab) left the thread
//   in its old state, so the same button could only fail again.
// - A bell link to a ticket that is not on this account said "try again".
// - Resolve's toast cut an emoji in the subject in half.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const now = Date.now();

// Real jar for everything but this user's tickets; every write is stubbed.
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

// One ticket whose server-side status the test changes "elsewhere".
function oneTicket(id, subject = 'Trade offer never arrived') {
  const s = { status: 'WAITING_STAFF' };
  const ticket = () => ({ id, userId: 3, subject, category: 'TRADE', status: s.status, createdAt: now - 86_400_000, updatedAt: now - 3_600_000 });
  const read = (p) => {
    if (p === '/api/support/tickets') return json([ticket()]);
    if (p === `/api/support/tickets/${id}`) return json({ ticket: ticket(), messages: [
      { id: id * 10, ticketId: id, author: 'USER', authorName: 'PixelPusher', body: 'My trade offer never arrived.', createdAt: now - 86_400_000 },
      { id: id * 10 + 1, ticketId: id, author: 'STAFF', authorName: 'Dana', body: 'Looking into it.', createdAt: now - 3_600_000 },
    ] });
    return null;
  };
  return { s, ticket, read };
}
async function openThread(page, id) {
  await signIn(page, 3);
  await page.goto(`${JAR}/support?status=all`);
  await page.locator(`tr[data-ticket-id="${id}"]`).click({ timeout: 20_000 });
  await expect(page.getByRole('heading', { name: new RegExp(`^#${id} · `) })).toBeVisible();
}
const reopenBtn = (page) => page.getByRole('button', { name: /^\W*Reopen$/ });

test.describe('pass237c · support ticket thread (real jar, tickets and writes stubbed)', () => {
  test('a reply refused because staff closed the ticket shows it Resolved with Reopen, and the reply is kept', async ({ page }) => {
    const t = oneTicket(23701);
    await useJar(page, {
      read: t.read,
      write: (p) => {
        if (p === '/api/support/tickets/23701/reply') return json({ code: 'RESOLVED', message: 'Ticket is already resolved' }, 400);
        if (p === '/api/support/tickets/23701/reopen') { t.s.status = 'WAITING_STAFF'; return json(t.ticket()); }
        return json({ ok: true });
      },
    });
    await openThread(page, 23701);
    t.s.status = 'RESOLVED'; // closed by staff meanwhile
    const box = page.getByRole('textbox', { name: 'Reply to support' });
    await box.fill('It arrived after all, thanks');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.locator('.sale-toast').first()).toContainText(/Could not send your reply on ticket #23701/);
    // The thread says what happened and offers Reopen instead of a Send that fails again.
    await expect(reopenBtn(page)).toBeVisible();
    await expect(box).toHaveCount(0);
    await expect(page.getByText(/Trade · Resolved/)).toBeVisible();
    await reopenBtn(page).click();
    await expect(page.getByRole('textbox', { name: 'Reply to support' })).toHaveValue('It arrived after all, thanks');
  });

  test('Mark Resolved refused as already resolved shows the ticket Resolved with Reopen', async ({ page }) => {
    const t = oneTicket(23702);
    await useJar(page, {
      read: t.read,
      write: (p) => (p === '/api/support/tickets/23702/resolve'
        ? json({ code: 'ALREADY_RESOLVED', message: 'Ticket is already resolved' }, 400) : json({ ok: true })),
    });
    await openThread(page, 23702);
    t.s.status = 'RESOLVED'; // resolved in another tab
    await page.getByRole('button', { name: 'Mark Resolved', exact: true }).click();
    await expect(page.locator('.sale-toast').first()).toContainText(/Could not mark ticket #23702 resolved/);
    await expect(reopenBtn(page)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark Resolved', exact: true })).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'Reply to support' })).toHaveCount(0);
  });

  test('Reopen refused as not resolved brings the reply box back', async ({ page }) => {
    const t = oneTicket(23703);
    t.s.status = 'RESOLVED';
    await useJar(page, {
      read: t.read,
      write: (p) => (p === '/api/support/tickets/23703/reopen'
        ? json({ code: 'NOT_RESOLVED', message: 'Only resolved tickets can be reopened' }, 400) : json({ ok: true })),
    });
    await openThread(page, 23703);
    t.s.status = 'WAITING_USER'; // staff reopened and answered meanwhile
    await reopenBtn(page).click();
    await expect(page.locator('.sale-toast').first()).toContainText(/Could not reopen ticket #23703/);
    await expect(page.getByRole('textbox', { name: 'Reply to support' })).toBeVisible();
    await expect(reopenBtn(page)).toHaveCount(0);
    await expect(page.getByText(/Trade · Waiting you/)).toBeVisible();
  });

  test('a ticket link for a ticket not on this account says so instead of "try again"', async ({ page }) => {
    // The real jar answers 404 for a ticket id this user does not own.
    await useJar(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/support?ticket=987654321`);
    const toast = page.locator('.sale-toast').filter({ hasText: /ticket/i }).first();
    await expect(toast).toBeVisible({ timeout: 15_000 });
    await expect(toast).not.toContainText(/try again/i);
    await expect(toast).toContainText(/Ticket #987654321 was not found on this account/);
  });

  test('Resolve toast keeps an emoji at the 40-character cut whole', async ({ page }) => {
    const subject = 'a'.repeat(39) + '\u{1F389} party issue';
    const t = oneTicket(23705, subject);
    await useJar(page, {
      read: t.read,
      write: (p) => {
        if (p === '/api/support/tickets/23705/resolve') { t.s.status = 'RESOLVED'; return json(t.ticket()); }
        return json({ ok: true });
      },
    });
    await openThread(page, 23705);
    await page.getByRole('button', { name: 'Mark Resolved', exact: true }).click();
    const toast = page.locator('.sale-toast').filter({ hasText: /Ticket #23705/ }).first();
    await expect(toast).toContainText('resolved.');
    const text = await toast.evaluate((el) => el.textContent || '');
    // No lone surrogate (half an emoji) and the emoji itself is there.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)).toBe(false);
    expect(text).toContain('a'.repeat(39) + '\u{1F389}…');
  });
});
