// @ts-check
const { test, expect } = require('@playwright/test');
const { written, gate } = require('./steady');
const { confirmAll } = require('./ask');

// Defect pass 203.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const slow = (body, ms = 800) => (r) => new Promise((ok) => setTimeout(ok, ms)).then(() => r.fulfill(json(body)));

async function signedIn(page) {
  await confirmAll(page);
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
async function asAdmin(page) {
  await signedIn(page);
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
}


// Defect pass 203 (Profile > Reviews and the Notifications page).
// - Given reviews: an edit's slow re-read landed after a quicker delete's and
//   put the deleted review back on the page.
// - Given reviews: a second review's Save, pressed after the first save had
//   answered but while its re-read was still loading, did nothing.
// - Received reviews: the same for a second reply, and the slow re-read of the
//   first reply then dropped the second one from the page.
// - Notifications: Mark all read pressed again before the reload landed
//   toasted "Marked 3 notifications read." a second time.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Real jar for reads; every write is stubbed, so no server data changes.
// `read(path, req)` may answer a GET the seed has no data for.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
  await confirmAll(page);
  await page.addInitScript(() => {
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
const given = (id, who, comment) => ({ id, tradeId: id + 100, rating: 4, comment, toUserId: 7, toUserName: who, createdAt: Date.now() - 3600e3 });

test.describe('pass203 · Profile > Reviews saves and deletes (real jar, writes stubbed)', () => {
  test('a review deleted while an edit re-reads the list stays deleted', async ({ page }) => {
    const gone = new Set();
    let saves = 0;
    await useJar(page, {
      read: async (p) => {
        if (p !== '/api/reviews/mine') return null;
        const list = [given(31, 'abe', 'Fast'), given(32, 'bea', 'Slow')].filter((r) => !gone.has(r.id));
        // The edit's re-read (read before the delete) answers last.
        if (saves === 1 && gone.size === 0) await later(1500);
        return json(list);
      },
      write: (p) => {
        const m = p.match(/^\/api\/reviews\/(\d+)$/);
        if (m) gone.add(Number(m[1]));
        if (p === '/api/reviews') saves++;
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/reviews?view=given`);
    await page.getByRole('button', { name: 'Edit your review of abe' }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Edit your review comment' }).fill('Fast and friendly');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByRole('button', { name: 'Delete your review of bea' }).click();
    await expect(page.locator('#sb-toast-host').getByText(/updated/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete your review of bea' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit your review of abe' })).toBeVisible();
  });

  test("another review's Save works once the first save has answered", async ({ page }) => {
    let saves = 0;
    await useJar(page, {
      read: async (p) => {
        if (p !== '/api/reviews/mine') return null;
        const list = [given(31, 'abe', 'Fast'), given(32, 'bea', 'Slow')];
        if (saves === 1) await later(2500);
        return json(list);
      },
      write: (p) => { if (p === '/api/reviews') saves++; return json({ ok: true }); },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/reviews?view=given`);
    const box = page.getByRole('textbox', { name: 'Edit your review comment' });
    await page.getByRole('button', { name: 'Edit your review of abe' }).click({ timeout: 20_000 });
    await box.fill('Fast and friendly');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect.poll(() => saves).toBe(1);
    await page.getByRole('button', { name: 'Edit your review of bea' }).click();
    await box.fill('Slow, but it arrived');
    // The first save answered: this box is not saving anything, though the
    // list is still re-reading (2.5 s).
    const save = page.getByRole('button', { name: /^(Save changes|Saving…)$/ });
    await expect(save).toHaveText('Save changes', { timeout: 1000 });
    await save.click({ force: true });
    await expect.poll(() => saves, { timeout: 1000 }).toBe(2);
  });

  test("a second reply posted while the first one's re-read loads is sent and stays", async ({ page }) => {
    const replies = {};
    let posts = 0;
    const reread = gate();
    const rev = (id, who) => ({ id, rating: 5, comment: 'Thanks ' + id, fromDisplayName: who, createdAt: Date.now() - 3600e3, sellerReply: replies[id] || null });
    await useJar(page, {
      read: async (p) => {
        if (p !== '/api/reviews/user/2') return null;
        const list = [rev(41, 'Abe'), rev(42, 'Bea')];
        if (posts === 1) await reread.wait;
        return json(list);
      },
      write: (p, req) => {
        const m = p.match(/^\/api\/reviews\/(\d+)\/reply$/);
        if (m) { posts++; replies[m[1]] = JSON.parse(req.postData() || '{}').reply || null; }
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/reviews`);
    const box = page.getByRole('textbox', { name: 'Seller reply to review' });
    await page.getByRole('button', { name: /^Reply to Abe.s review$/ }).click({ timeout: 20_000 });
    await box.fill('Glad it arrived, Abe');
    await page.getByRole('button', { name: 'Post reply' }).click();
    await expect.poll(() => posts).toBe(1);
    await page.getByRole('button', { name: /^Reply to Bea.s review$/ }).click();
    await box.fill('Thanks Bea');
    await page.getByRole('button', { name: /^(Post reply|Saving…)$/ }).click({ force: true });
    await expect.poll(() => posts).toBe(2);
    reread.open();
    await expect(page.locator('#sb-toast-host').getByText(/Reply posted to @Abe.s review/)).toBeVisible();
    await expect(written(page, 'Thanks Bea', { exact: true })).toBeVisible();
    await expect(written(page, 'Glad it arrived, Abe', { exact: true })).toBeVisible();
  });
});

test.describe('pass203 · Notifications Mark all read (real jar, writes stubbed)', () => {
  test('pressing Mark all read again before the reload lands does not toast the same rows twice', async ({ page }) => {
    let marked = false;
    let posts = 0;
    const items = () => [1, 2, 3].map((i) => ({ id: 9100 + i, kind: 'TRADE_SENT', title: 'Trade note ' + i, body: 'Item sent', read: marked, createdAt: Date.now() - i * 60e3, path: '/market' }));
    await useJar(page, {
      read: async (p) => {
        if (p !== '/api/notifications') return null;
        const body = { items: items(), unread: marked ? 0 : 3 };
        // The reload after the first press is slow.
        if (posts === 1) await later(2500);
        return json(body);
      },
      write: (p) => { if (p.endsWith('/read-all')) { posts++; marked = true; } return json({ ok: true }); },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/notifications`);
    const btn = page.getByRole('button', { name: 'Mark all read' });
    const toasts = page.locator('#sb-toast-host').getByText(/^Marked \d+ notifications? read\.$/);
    await btn.click({ timeout: 20_000 });
    await expect(toasts).toHaveCount(1);
    await btn.click();
    await page.waitForTimeout(400);
    expect(await toasts.count()).toBe(1);
    // The rows read as read at once, not after the reload.
    await expect(page.getByRole('button', { name: /^Unread\. Open notification: Trade note/ })).toHaveCount(0);
  });
});
