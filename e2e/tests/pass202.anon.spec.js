// @ts-check
const { test, expect } = require('@playwright/test');
const { written, gate } = require('./steady');

// Defect pass 202.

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


// Defect pass 202 (stall reviews).
// - Two quick seller replies: the slow re-read from the first reply landed
//   last and wiped the second reply off the page.
// - A failed "Remove reply" left its error on the reply box opened next
//   (aria-invalid + a red alert about the removal).
// - A review that answered after the buyer left the stall and came back
//   closed the form they had opened since and threw away its text.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Real jar for reads; every write is stubbed, so no server data changes.
// `read(path, req)` may answer a GET the seed has no data for.
async function useJar(page, { read = () => null, write = () => json({ id: 9001, ok: true }) } = {}) {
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
const review = (id, name, extra = {}) => ({
  id, rating: 4, comment: 'Smooth trade ' + id, fromDisplayName: name,
  createdAt: Date.now() - 3600e3, helpfulCount: 0, sellerReply: null, ...extra,
});

test.describe('pass202 · stall seller replies (real jar, writes stubbed)', () => {
  test('two quick replies both stay on the page', async ({ page }) => {
    const replies = { 501: null, 502: null };
    let posted = 0;
    const reread = gate();
    await useJar(page, {
      read: async (p) => {
        if (p !== '/api/reviews/user/2') return null;
        const list = [review(501, 'Abe', { sellerReply: replies[501] }), review(502, 'Bea', { sellerReply: replies[502] })];
        // The re-read after the first reply answers after the second one's.
        if (posted === 1) await reread.wait;
        return json(list);
      },
      write: (p, req) => {
        const m = p.match(/^\/api\/reviews\/(\d+)\/reply$/);
        if (m) { posted++; replies[m[1]] = JSON.parse(req.postData() || '{}').reply || null; }
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    const box = page.getByRole('textbox', { name: 'Public reply to this review' });
    await page.getByRole('button', { name: /^Reply to Abe.s review$/ }).click({ timeout: 20_000 });
    await box.fill('Thanks Abe');
    await page.getByRole('button', { name: 'Post reply' }).click();
    // The first box is there, locked, until its reply is saved.
    await expect(box).toHaveCount(0);
    await page.getByRole('button', { name: /^Reply to Bea.s review$/ }).click();
    await box.fill('Thanks Bea');
    await page.getByRole('button', { name: 'Post reply' }).click();
    await expect(page.getByRole('button', { name: /^Edit reply to Bea.s review$/ })).toBeVisible();
    reread.open();
    await page.waitForTimeout(500);
    await expect(written(page, 'Thanks Abe', { exact: true })).toBeVisible();
    await expect(written(page, 'Thanks Bea', { exact: true })).toBeVisible();
  });

  test('a failed Remove reply does not mark the reply box opened next', async ({ page }) => {
    await useJar(page, {
      read: (p) => (p === '/api/reviews/user/2' ? json([review(501, 'Abe', { sellerReply: 'Thanks!' })]) : null),
      write: (p) => (/\/reply$/.test(p) ? json({ error: 'Reply could not be removed right now.' }, 409) : json({ ok: true })),
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /^Remove reply to Abe.s review$/ }).click({ timeout: 20_000 });
    await expect(page.getByRole('alert').filter({ hasText: /could not be removed/ })).toBeVisible();
    await page.getByRole('button', { name: /^Edit reply to Abe.s review$/ }).click();
    const box = page.getByRole('textbox', { name: 'Public reply to this review' });
    await expect(box).toBeFocused();
    await expect(box).toHaveValue('Thanks!');
    await expect(box).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('alert').filter({ hasText: /could not be removed/ })).toHaveCount(0);
  });
});

test.describe('pass202 · stall Leave a review late answer (real jar, writes stubbed)', () => {
  test('a review that answers after leaving and coming back keeps the form opened since', async ({ page }) => {
    const now = Date.now();
    const trades = [7001, 7002].map((t, i) => ({ tradeId: t, itemName: i ? 'Chef Hat' : 'Wizard Hat', price: 5, settledAt: now - 1e6, reviewed: false }));
    let reviewPosts = 0;
    await useJar(page, {
      read: (p) => (p === '/api/reviews/eligible/2' ? json(trades) : p === '/api/reviews/user/2' ? json([]) : null),
      write: async (p) => {
        if (p === '/api/reviews') { reviewPosts++; await later(2500); }
        return json({ id: 9001, ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: 'Write review' }).first().click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: /^Review comment/ });
    await box.fill('Great seller');
    await page.getByRole('button', { name: '5 stars' }).click();
    await page.getByRole('button', { name: 'Submit review' }).click();
    await expect.poll(() => reviewPosts).toBe(1);
    // Off to Help (the g h shortcut) and straight Back to the stall.
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.press('g');
    await page.keyboard.press('h');
    await expect(page).toHaveURL(/\/help$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/stall\/2/);
    await page.getByRole('button', { name: 'Write review' }).nth(1).click({ timeout: 20_000 });
    await box.fill('Chef hat arrived fast');
    await expect(page.getByText(/Review posted for @AtlasTrades/)).toBeVisible({ timeout: 10_000 });
    await expect(box).toHaveValue('Chef hat arrived fast');
    await expect(page.getByRole('heading', { name: /Leave a review · Chef Hat/ })).toBeVisible();
  });
});
