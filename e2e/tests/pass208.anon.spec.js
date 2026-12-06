// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 208.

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


// Defect pass 208 (sign-out / sign-in in another tab on pages left open).
// - /notifications and Profile kept the last account's data after it signed
//   out in another tab: when another account signed in there, the page showed
//   the previous account's notifications (or Personal Info email and setup
//   steps) until the new account's own read answered.
// - Loadout Lab's "New loadout name" box (and the stall bio editor on the
//   owner's stall) stayed open after a sign-out in another tab, with its
//   Create / Save still live, though the button that opens it had gone.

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

// ...and another account signs in there. The mark is written once the page
// there has loaded, so this tab hears it even if it was re-checking already.
async function signInElsewhere(other, id) {
  await signIn(other, id);
  await other.goto(`${JAR}/help`);
  await other.getByRole('button', { name: /^User menu/ }).waitFor({ timeout: 20_000 });
  await other.evaluate(() => localStorage.setItem('sb_signed_in', String(Date.now())));
}

// Seed data has no notifications for users 2 and 3: the reads are stubbed.
// Carol's (user 3) inbox answers at once; the next account's read is slow.
function notificationReads(state) {
  const carol = [{ id: 901, kind: 'TRADE_COMPLETED', title: 'Carol private sale note', body: 'Your Wizard Hat sold.', read: false, createdAt: Date.now() - 60_000 }];
  return async (p) => {
    if (p === '/api/notifications/unread-count') return json({ unread: state.who === 3 ? 1 : 0 });
    if (p !== '/api/notifications') return null;
    if (state.who === 3) return json({ items: carol, unread: 1 });
    await later(8000);
    return json({ items: [], unread: 0 });
  };
}

test.describe('pass208 · notifications across accounts (real jar, reads stubbed)', () => {
  test('after a sign-out and another sign-in elsewhere, /notifications does not show the last account.s rows', async ({ page, context }) => {
    const state = { who: 3 };
    await useJar(page, { read: notificationReads(state) });
    await signIn(page, 3);
    await page.goto(`${JAR}/notifications`);
    const row = page.getByRole('button', { name: /^Unread\. Open notification: Carol private sale note/ });
    await expect(row).toBeVisible({ timeout: 20_000 });
    const other = await signOutElsewhere(context);
    await expect(page.getByRole('heading', { name: /^Sign in required$/ })).toBeVisible({ timeout: 10_000 });
    // AtlasTrades (user 2) signs in in the other tab.
    state.who = 2;
    await signInElsewhere(other, 2);
    await expect(page.getByRole('button', { name: /^User menu/ })).toBeVisible({ timeout: 10_000 });
    // Their own read is still out: the page waits for it, not shows Carol's row.
    await expect(row).toHaveCount(0);
    await expect(page.getByTestId('notifications-skeleton')).toBeVisible();
    await expect(page.getByRole('heading', { name: /Quiet so far|caught up/i })).toBeVisible({ timeout: 15_000 });
    await expect(row).toHaveCount(0);
  });

  test('after a sign-out and another sign-in elsewhere, Profile > Personal Info does not show the last account.s email', async ({ page, context }) => {
    const state = { who: 3 };
    await signIn(page, 3);
    // Seed users have no email: give PixelPusher (user 3) one on the read.
    const carol = await (await page.request.get(`${JAR}/api/profile/me`)).json();
    carol.user.email = 'carol.private@example.test';
    await useJar(page, {
      read: async (p) => {
        if (p !== '/api/profile/me') return null;
        if (state.who === 3) return json(carol);
        await later(8000);
        return null;
      },
    });
    await page.goto(`${JAR}/profile/personal`);
    const email = page.getByText(/carol\.private@example\.test/);
    await expect(email).toBeVisible({ timeout: 20_000 });
    const other = await signOutElsewhere(context);
    await expect(page.getByRole('heading', { name: /^Sign in required$/ })).toBeVisible({ timeout: 10_000 });
    state.who = 2;
    await signInElsewhere(other, 2);
    await expect(page.getByRole('button', { name: /^User menu/ })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: /^Edit email address$/ })).toBeVisible();
    await expect(email).toHaveCount(0);
  });
});

test.describe('pass208 · signed-in boxes after a sign-out elsewhere (real jar)', () => {
  test('Loadout Lab: the New loadout name box closes when the account signs out in another tab', async ({ page, context }) => {
    await useJar(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout`);
    await page.getByRole('button', { name: /^\+ Create$/ }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: /^New loadout name$/ });
    await box.fill('Weekend fit');
    await signOutElsewhere(context);
    await expect(page.getByRole('tab', { name: /^My Loadouts$/ })).toHaveCount(0, { timeout: 10_000 });
    await expect(box).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Create$/ })).toHaveCount(0);
  });

  test('stall bio: the owner.s open bio editor closes when the account signs out in another tab', async ({ page, context }) => {
    // The seed stall has no bio: give PixelPusher (user 3) one on the read.
    const stall = await (await page.request.get(`${JAR}/api/listings/stall/3`)).json();
    stall.seller.stallBio = 'Fast trades, evenings UTC.';
    await useJar(page, { read: (p) => (p === '/api/listings/stall/3' ? json(stall) : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/3`);
    await page.getByRole('button', { name: /Edit/ }).filter({ hasText: /Edit/ }).first().click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: /^Stall bio$/ });
    await box.fill('Fast trades, weekends too.');
    await signOutElsewhere(context);
    await expect(page.getByRole('link', { name: /Manage stall/ })).toHaveCount(0, { timeout: 10_000 });
    await expect(box).toHaveCount(0);
    await expect(page.getByText(/Fast trades, evenings UTC\./)).toBeVisible();
  });
});
