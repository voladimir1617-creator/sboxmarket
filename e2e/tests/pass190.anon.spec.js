// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 190.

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


// Pass 190: a Profile > Reviews save that answers after another review's
// box was opened leaves that box (and what was typed in it) alone, on the
// Given and the Received tab; and an unread notification opened on the
// Notifications page goes to its target at once, so a mark-read that
// answers after the user moved on no longer pulls them there.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed so no server data changes.
async function useJar(page) {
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
    if (req.method() !== 'GET') return r.fulfill(json({}));
    return r.fallback();
  });
}

function hold() {
  let release;
  const held = new Promise((ok) => { release = ok; });
  return { held, release: () => release() };
}

const NOW = Date.now();

test.describe('pass190 · Profile Reviews editors (real jar)', () => {
  test('saving a Given review leaves the review opened meanwhile open with its text', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    const GIVEN = [
      { id: 9301, tradeId: 7301, rating: 5, comment: 'Fast trade.', toUserId: 2, toUserName: 'AtlasTrades', createdAt: NOW - 86_400_000 },
      { id: 9302, tradeId: 7302, rating: 4, comment: 'Fine.', toUserId: 4, toUserName: 'NovaSkins', createdAt: NOW - 2 * 86_400_000 },
    ];
    await page.route(`${JAR}/api/reviews/mine`, (r) => r.fulfill(json(GIVEN)));
    const save = hold();
    await page.route(`${JAR}/api/reviews`, async (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      await save.held;
      await r.fulfill(json({ id: 9301, rating: 5 }));
    });
    await page.goto(`${JAR}/profile/reviews?view=given`);
    await page.getByRole('button', { name: 'Edit your review of AtlasTrades' }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByRole('button', { name: 'Edit your review of NovaSkins' }).click();
    const box = page.getByRole('textbox', { name: 'Edit your review comment' });
    await box.fill('Slow to accept the offer.');
    save.release();
    await expect(page.getByText(/review for @AtlasTrades updated/).first()).toBeVisible();
    await expect(box).toHaveValue('Slow to accept the offer.');
  });

  test('posting a reply leaves the reply box opened meanwhile on another review open', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    const RECEIVED = [
      { id: 9401, rating: 5, comment: 'Great seller.', fromDisplayName: 'buyerA', createdAt: NOW - 3_600_000 },
      { id: 9402, rating: 3, comment: 'Took a while.', fromDisplayName: 'buyerB', createdAt: NOW - 7_200_000 },
    ];
    await page.route(`${JAR}/api/reviews/user/3`, (r) => r.fulfill(json(RECEIVED)));
    const post = hold();
    await page.route(`${JAR}/api/reviews/9401/reply`, async (r) => { await post.held; await r.fulfill(json({ ok: true })); });
    await page.goto(`${JAR}/profile/reviews`);
    await page.getByRole('button', { name: "Reply to buyerA's review" }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Seller reply to review' }).fill('Thanks!');
    await page.getByRole('button', { name: 'Post reply' }).click();
    await page.getByRole('button', { name: "Reply to buyerB's review" }).click();
    const box = page.getByRole('textbox', { name: 'Seller reply to review' });
    await box.fill('Steam held the item for a day.');
    post.release();
    await expect(page.getByText(/Reply posted to @buyerA.s review/).first()).toBeVisible();
    await expect(box).toHaveValue('Steam held the item for a day.');
  });
});

test.describe('pass190 · Notifications page open (real jar)', () => {
  test('an unread notification opens its target at once, not when mark-read answers', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    const N = { id: 88001, kind: 'REVIEW_RECEIVED', title: 'New 5★ review', body: 'buyerA rated you', path: '/profile/reviews', read: false, createdAt: NOW - 60_000 };
    await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill(json({ items: [N], unread: 1 })));
    const mark = hold();
    await page.route(`${JAR}/api/notifications/88001/read`, async (r) => { await mark.held; await r.fulfill(json({ ok: true })); });
    await page.goto(`${JAR}/notifications`);
    await page.getByRole('button', { name: /^Unread\. Open notification: New 5★ review/ }).click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/profile\/reviews$/);
    mark.release();
  });
});
