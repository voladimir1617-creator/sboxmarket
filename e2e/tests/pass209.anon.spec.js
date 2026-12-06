// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 209.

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


// Defect pass 209 (signed-in pages left open across a sign-out / account
// switch in another tab; the public stall page).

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
// Another tab signs out (cookies gone; the app there drops its sign-in mark).
async function signOutElsewhere(context) {
  await context.clearCookies();
  const other = await context.newPage();
  await useJar(other);
  await other.goto(`${JAR}/help`);
  await other.evaluate(() => localStorage.setItem('sb_signed_out', String(Date.now())));
  return other;
}
// ...and another account signs in there.
async function signInElsewhere(other, id) {
  await signIn(other, id);
  await other.goto(`${JAR}/help`);
  await other.getByRole('button', { name: /^User menu/ }).waitFor({ timeout: 20_000 });
  await other.evaluate(() => localStorage.setItem('sb_signed_in', String(Date.now())));
}

test.describe('pass209 · viewer-only state on a page re-read for a new viewer (real jar, reads stubbed)', () => {
  test('stall: the last account.s block banner and "Delete my review" go when it signs out in another tab', async ({ page, context }) => {
    const state = { who: 3 };
    const stall = await (await page.request.get(`${JAR}/api/listings/stall/2`)).json();
    // Seed data has no reviews of AtlasTrades (user 2): PixelPusher (user 3) wrote one.
    const review = { id: 501, rating: 4, comment: 'Quick trade, thanks.', fromDisplayName: 'PixelPusher', createdAt: Date.now() - 86_400_000, helpfulCount: 1 };
    await useJar(page, {
      read: async (p) => {
        if (p !== '/api/listings/stall/2' && p !== '/api/reviews/user/2') return null;
        // PixelPusher blocked this seller and wrote the review; a guest's reads are slow.
        if (state.who === 3) return json(p.includes('reviews') ? [{ ...review, mine: true, viewerHasVoted: true }] : { ...stall, blockedByViewer: true });
        await later(8000);
        return json(p.includes('reviews') ? [{ ...review, mine: false, viewerHasVoted: false }] : { ...stall, blockedByViewer: false });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    const banner = page.getByText(/^You.ve blocked this seller$/);
    const del = page.getByRole('button', { name: /^Delete my review$/ });
    await expect(banner).toBeVisible({ timeout: 20_000 });
    await expect(del).toHaveCount(1);
    state.who = 0;
    await signOutElsewhere(context);
    await expect(page.getByRole('button', { name: /^Blocked$/ })).toHaveCount(0, { timeout: 10_000 });
    await expect(banner).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Unblock$/ })).toHaveCount(0);
    await expect(del).toHaveCount(0);
    // The stall itself stays up while the guest read is out.
    await expect(page.getByText(/^Quick trade, thanks\.$/)).toBeVisible();
  });

  test('loadout: after a sign-out and another sign-in elsewhere, the page does not show the last account.s Favorited', async ({ page, context }) => {
    const state = { who: 3 };
    const loadout = await (await page.request.get(`${JAR}/api/loadouts/1`)).json();
    await useJar(page, {
      read: async (p) => {
        if (p !== '/api/loadouts/1') return null;
        // PixelPusher (user 3) favorited it; the next reads are slow.
        if (state.who === 3) return json({ ...loadout, favorited: true });
        await later(8000);
        return json({ ...loadout, favorited: false });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/1`);
    await expect(page.getByRole('button', { name: /Favorited$/ })).toHaveAttribute('aria-pressed', 'true', { timeout: 20_000 });
    state.who = 2;
    const other = await signOutElsewhere(context);
    await expect(page.getByRole('button', { name: /^Sign in to clone$/ })).toBeVisible({ timeout: 10_000 });
    await signInElsewhere(other, 2);
    await expect(page.getByRole('button', { name: /Clone$/ })).toBeVisible({ timeout: 10_000 });
    // AtlasTrades (user 2) never favorited it; their own read is still out.
    await expect(page.getByRole('button', { name: /Favorited$/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Favorite$/ })).toHaveAttribute('aria-pressed', 'false');
  });
});
