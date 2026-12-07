// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 210.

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


// Defect pass 210 (stale error state after an expired session and a
// sign-in without a reload; the public stall page).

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
    const body = await read(u.pathname, req);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const EXPIRED = json({ error: 'Your session expired — sign in again to continue.' }, 401);
// The tab is focused again after signing in elsewhere: the app re-asks who is signed in.
const refocus = (page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));

test.describe('pass210 · stall editors after an expired session (real jar, writes stubbed)', () => {
  test('stall bio: signing back in without a reload drops the stale "session expired" error', async ({ page }) => {
    await useJar(page, { write: (p) => (p === '/api/profile/stall-bio' ? EXPIRED : json({ ok: true })) });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await page.getByTitle(/Edit your stall bio|Add a short bio/).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Stall bio' });
    await box.fill('Fast trades, DMs open');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    // The 401 signs the page out; the editor goes with the owner's controls.
    await expect(page.getByRole('button', { name: /^User menu/ })).toHaveCount(0, { timeout: 10_000 });
    await expect(box).toHaveCount(0);
    await refocus(page);
    await expect(page.getByRole('button', { name: /^User menu/ })).toBeVisible({ timeout: 10_000 });
    // The editor is back with the typed bio, but the expiry is over.
    await expect(box).toHaveValue('Fast trades, DMs open');
    await expect(box).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('alert').filter({ hasText: /session expired/i })).toHaveCount(0);
  });

  test('stall review reply: signing back in without a reload drops the stale "session expired" error', async ({ page }) => {
    // Seed data has no reviews for AtlasTrades (user 2): one from a buyer.
    const reviews = [{ id: 901, rating: 4, comment: 'Quick trade', fromUserId: 5, fromDisplayName: 'EmberWolf', toUserId: 2, createdAt: Date.now() - 3_600_000, helpfulCount: 0 }];
    await useJar(page, {
      read: (p) => (p === '/api/reviews/user/2' ? json(reviews) : null),
      write: (p) => (p === '/api/reviews/901/reply' ? EXPIRED : json({ ok: true })),
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    const reply = page.getByRole('button', { name: /^Reply to EmberWolf.s review$/ });
    await reply.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await reply.click();
    const box = page.getByRole('textbox', { name: 'Public reply to this review' });
    await box.fill('Thanks for trading!');
    await page.getByRole('button', { name: 'Post reply', exact: true }).click();
    await expect(page.getByRole('button', { name: /^User menu/ })).toHaveCount(0, { timeout: 10_000 });
    await expect(box).toHaveCount(0);
    await refocus(page);
    await expect(page.getByRole('button', { name: /^User menu/ })).toBeVisible({ timeout: 10_000 });
    await expect(box).toHaveValue('Thanks for trading!');
    await expect(box).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('alert').filter({ hasText: /session expired/i })).toHaveCount(0);
  });
});

