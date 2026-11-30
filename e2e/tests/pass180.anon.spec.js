// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 180.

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

// Pass 180: sign-out in another tab; Settings test-ding status re-announced.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads. Every write is stubbed here (sign-out included), so the
// server session and data are never touched; once a tab "signs out", the
// session check answers signed out for the whole browser, as the server would.
async function jarContext(browser) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  await context.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  const state = { signedOut: false, writesAfterSignOut: [] };
  await context.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      // A tab that navigates away (Sign out everywhere loads /) can drop the
      // request mid-flight; that is not a failure of the page under test.
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') {
      if (u.pathname === '/api/auth/steam/logout' || u.pathname === '/api/profile/sign-out-everywhere') { state.signedOut = true; return r.fulfill(json({ ok: true })); }
      if (state.signedOut) { state.writesAfterSignOut.push(u.pathname); return r.fulfill(json({ error: 'Not signed in' }, 401)); }
      return r.fulfill(json({}));
    }
    if (state.signedOut && u.pathname === '/api/auth/steam/me') return r.fulfill(json({ signedIn: false }));
    return r.fallback();
  });
  const page = await context.newPage();
  await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
  return { context, page, state };
}

test.describe('pass180 · sign-out in another tab (real jar, writes stubbed)', () => {
  test('a tab left open on /notifications follows a sign-out made in another tab', async ({ browser }) => {
    const { context, page: a, state } = await jarContext(browser);
    await a.goto(`${JAR}/notifications`);
    const menuA = a.locator('[aria-label^="User menu"]');
    await expect(menuA).toBeVisible({ timeout: 20_000 });

    const b = await context.newPage();
    await b.goto(`${JAR}/market`);
    const menuB = b.locator('[aria-label^="User menu"]');
    await expect(menuB).toBeVisible({ timeout: 20_000 });
    await menuB.click();
    await b.getByRole('menuitem', { name: /Logout/ }).click();
    await expect(b.locator('.steam-btn').first()).toBeVisible();

    // Nothing is done in tab A: it must drop the signed-in header on its own,
    // not wait for a click that sends a request the server refuses.
    await expect(menuA).toHaveCount(0, { timeout: 5000 });
    await expect(a.locator('.steam-btn').first()).toBeVisible();
    expect(state.writesAfterSignOut).toEqual([]);
    await context.close();
  });

  test('a stall left open drops its Follow button after a sign-out in another tab', async ({ browser }) => {
    const { context, page: a } = await jarContext(browser);
    await a.goto(`${JAR}/stall/1`);
    const follow = a.getByRole('button', { name: /^\+\s*Follow/ });
    await follow.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await expect(follow).toBeVisible();

    const b = await context.newPage();
    await b.goto(`${JAR}/market`);
    await b.locator('[aria-label^="User menu"]').click({ timeout: 20_000 });
    await b.getByRole('menuitem', { name: /Logout/ }).click();

    await expect(a.locator('[aria-label^="User menu"]')).toHaveCount(0, { timeout: 5000 });
    await expect(follow).toHaveCount(0);
    await context.close();
  });

  test('Sign out everywhere on Personal Info signs out a tab left open on /notifications', async ({ browser }) => {
    const { context, page: a } = await jarContext(browser);
    await a.goto(`${JAR}/notifications`);
    const menuA = a.locator('[aria-label^="User menu"]');
    await expect(menuA).toBeVisible({ timeout: 20_000 });

    const b = await context.newPage();
    await b.goto(`${JAR}/profile/personal`);
    const btn = b.getByRole('button', { name: /^Sign out everywhere$/ });
    await btn.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await btn.click();
    await b.waitForURL(`${JAR}/`);

    await expect(menuA).toHaveCount(0, { timeout: 5000 });
    await expect(a.locator('.steam-btn').first()).toBeVisible();
    await context.close();
  });
});

test.describe('pass180 · Settings test notification status (stubbed)', () => {
  test('a second press of Send test notification is read out again', async ({ page }) => {
    await signedIn(page);
    await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
    await page.goto('/settings');
    const btn = page.getByRole('button', { name: /^Send test notification$/ });
    await expect(btn).toBeVisible({ timeout: 15_000 });
    const status = btn.locator('xpath=following-sibling::span[@role="status"]');
    await btn.click();
    await expect(status).not.toHaveText(/^\s*$/);
    const first = (await status.textContent()).trim();
    // Record what the live region shows from here on: a screen reader only
    // speaks a change, so the same text written over itself is silence.
    await status.evaluate((el) => {
      window.__seen = [];
      new MutationObserver(() => window.__seen.push(el.textContent.trim()))
        .observe(el, { childList: true, characterData: true, subtree: true });
    });
    await btn.click();
    await expect.poll(() => page.evaluate(() => window.__seen.at(-1))).toBe(first);
    const seen = await page.evaluate(() => window.__seen);
    // The region is emptied before the fresh result lands, so it is read again.
    expect(seen.slice(0, -1)).toContain('');
  });

  test('pressing Send test notification by keyboard after the result still runs it', async ({ page }) => {
    await signedIn(page);
    await page.goto('/settings');
    const btn = page.getByRole('button', { name: /^Send test notification$/ });
    await expect(btn).toBeVisible({ timeout: 15_000 });
    const status = btn.locator('xpath=following-sibling::span[@role="status"]');
    await btn.focus();
    await page.keyboard.press('Enter');
    await expect(status).not.toHaveText(/^\s*$/);
    await page.keyboard.press('Enter');
    await expect(status).not.toHaveText(/^\s*$/);
  });
});
