// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 204.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const slow = (body, ms = 800) => (r) => new Promise((ok) => setTimeout(ok, ms)).then(() => r.fulfill(json(body)));

async function signedIn(page) {
  await page.addInitScript(() => { window.confirm = () => true; });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
async function asAdmin(page) {
  await signedIn(page);
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
}


// Defect pass 204 (Profile > Support ticket thread).
// - A reply held the thread's busy latch until the thread re-read landed, so
//   Mark Resolved (or a second reply) pressed after the reply was sent did
//   nothing while that read was slow.
// - Reopen and Reply toasts did not name their ticket: one that answered after
//   another ticket was opened read as if that ticket had been reopened.
// - The ticket list had no ordering: a read started on "← Tickets" while Mark
//   Resolved was still sending answered last and showed the ticket Open again.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Real jar for reads; every write is stubbed, so no server data changes.
// User 2 has no support tickets in the seed, so the ticket reads are stubbed.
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
const T = (id, status, subject) => ({ id, subject, category: 'OTHER', status, createdAt: Date.now() - 3600e3, updatedAt: Date.now() - 3600e3 });
const SUBJ = { 6: 'Lost item', 7: 'Refund late', 8: 'Name change' };

test.describe('pass204 · Support ticket thread (real jar, writes stubbed)', () => {
  test('Mark Resolved pressed after a reply was sent works while the thread re-reads', async ({ page }) => {
    const st = { 6: 'OPEN' };
    let replied = false;
    let resolves = 0;
    let release;
    const held = new Promise((ok) => { release = ok; });
    await useJar(page, {
      read: async (p) => {
        if (p === '/api/support/tickets') return json([T(6, st[6], SUBJ[6])]);
        if (p === '/api/support/tickets/6') {
          // The thread re-read after the reply is slow.
          if (replied && !resolves) await Promise.race([held, later(15_000)]);
          return json({ ticket: T(6, st[6], SUBJ[6]), messages: [] });
        }
        return null;
      },
      write: (p) => {
        if (p === '/api/support/tickets/6/reply') { replied = true; st[6] = 'WAITING_STAFF'; }
        if (p === '/api/support/tickets/6/resolve') { resolves++; st[6] = 'RESOLVED'; }
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/support`);
    await page.getByRole('button', { name: /Open ticket #6/ }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Reply to support' });
    await box.fill('Any news?');
    await page.getByRole('button', { name: 'Send' }).click();
    // The reply has been answered: the box is emptied.
    await expect(box).toHaveValue('');
    try {
      // force: the press a pointer user makes, whatever the button looks like.
      await page.getByRole('button', { name: 'Mark Resolved' }).click({ force: true });
      await expect.poll(() => resolves, { timeout: 3000 }).toBe(1);
      await expect(page.locator('#sb-toast-host').getByText(/Ticket #6 — "Lost item" resolved/)).toBeVisible();
      await expect(page.getByRole('button', { name: /Reopen/ })).toBeVisible();
    } finally { release(); }
  });

  test('a Reopen or Reply that answers after another ticket opened names its own ticket', async ({ page }) => {
    const st = { 7: 'RESOLVED', 8: 'OPEN' };
    await useJar(page, {
      read: (p) => {
        if (p === '/api/support/tickets') return json([T(7, st[7], SUBJ[7]), T(8, st[8], SUBJ[8])]);
        const m = p.match(/^\/api\/support\/tickets\/(\d+)$/);
        if (m) return json({ ticket: T(+m[1], st[m[1]], SUBJ[m[1]]), messages: [] });
        return null;
      },
      write: async (p) => {
        if (/\/(reopen|reply)$/.test(p)) await later(1500);
        if (p.endsWith('/7/reopen')) st[7] = 'WAITING_STAFF';
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/support?status=all`);
    const toasts = page.locator('#sb-toast-host');
    // Reopen #7, then go to #8 before it answers.
    await page.getByRole('button', { name: /Open ticket #7/ }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: /Reopen/ }).click();
    await page.getByRole('button', { name: /Tickets/ }).click();
    await page.getByRole('button', { name: /Open ticket #8/ }).click();
    await expect(page.getByRole('heading', { name: /#8/ })).toBeVisible();
    await expect(toasts.getByText(/reopened/)).toBeVisible();
    await expect(toasts.getByText(/Ticket #7 — "Refund late" reopened/)).toBeVisible();
    // Reply on #8, then go to #7 before it answers.
    await page.getByRole('textbox', { name: 'Reply to support' }).fill('Please rename me');
    await page.getByRole('button', { name: 'Send' }).click();
    await page.getByRole('button', { name: /Tickets/ }).click();
    await page.getByRole('button', { name: /Open ticket #7/ }).click();
    await expect(page.getByRole('heading', { name: /#7/ })).toBeVisible();
    await expect(toasts.getByText(/Reply sent/)).toBeVisible();
    await expect(toasts.getByText(/Reply sent on ticket #8/)).toBeVisible();
  });

  test('a list read started before Mark Resolved answered does not show the ticket Open again', async ({ page }) => {
    const st = { 6: 'OPEN' };
    let slowArmed = false;
    let slowDone = false;
    await useJar(page, {
      read: async (p) => {
        if (p === '/api/support/tickets') {
          const snap = st[6];
          // The list read "← Tickets" starts while the resolve is in flight is slow.
          if (slowArmed) { slowArmed = false; await later(2500); slowDone = true; }
          return json([T(6, snap, SUBJ[6])]);
        }
        if (p === '/api/support/tickets/6') return json({ ticket: T(6, st[6], SUBJ[6]), messages: [] });
        return null;
      },
      write: async (p) => {
        if (p.endsWith('/resolve')) { await later(800); st[6] = 'RESOLVED'; }
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/support`);
    await page.getByRole('button', { name: /Open ticket #6/ }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Mark Resolved' }).click();
    slowArmed = true;
    await page.getByRole('button', { name: /Tickets/ }).click();
    await expect(page.locator('#sb-toast-host').getByText(/resolved/)).toBeVisible();
    await expect.poll(() => slowDone, { timeout: 10_000 }).toBe(true);
    await page.waitForTimeout(300);
    const status = page.getByRole('group', { name: 'Ticket status' });
    await expect(status.getByRole('button', { name: /^Resolved · 1$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Open ticket #6/ })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /No tickets in this filter/ })).toBeVisible();
  });
});
