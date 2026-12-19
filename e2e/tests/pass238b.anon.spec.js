// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 238b: the account menu's Profile/Settings items and Logout.
//  - A Ctrl/Cmd press on a menu item opens it in a new tab; the menu shut
//    anyway and keyboard focus fell to <body>.
//  - A slow sign-out acted on the page Logout was pressed on: once it landed
//    it threw a user who had gone on to a public page to the Market and took
//    focus out of the box they were typing in.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes. Set
// on the context so a tab opened from the menu is covered too.
async function useJar(page, { write = () => json({ ok: true }) } = {}) {
  const ctx = page.context();
  await ctx.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await ctx.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(await write(u.pathname, req));
    return r.fallback();
  });
}
// Records whether the app cancelled the last click: a capture listener keeps
// the event and reads defaultPrevented once dispatch has finished. A
// modifier press the app leaves alone is what makes the browser open the link
// in a new tab. Waiting on the new tab itself failed in CI: the background tab
// sometimes stayed on about:blank, or never opened (as pass108 found too).
async function recordClicks(page) {
  await page.addInitScript(() => {
    window.__click = null;
    window.addEventListener('click', (e) => {
      const a = e.target.closest && e.target.closest('a[href]');
      const mod = e.ctrlKey || e.metaKey;
      setTimeout(() => { window.__click = { href: a ? a.getAttribute('href') : null, mod, prevented: e.defaultPrevented }; }, 0);
    }, true);
  });
}
const lastClick = (page) => page.evaluate(() => window.__click);
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
async function openMenu(page) {
  const chip = page.locator('.user-chip');
  await chip.focus({ timeout: 20_000 });
  await page.keyboard.press('Enter');
  await expect(page.locator('#user-menu-panel')).toBeVisible();
  return chip;
}

test.describe('pass238b · account menu (real jar, writes stubbed)', () => {
  test('Ctrl+Enter on Profile opens a new tab and leaves the menu open with focus on Profile', async ({ page }) => {
    await useJar(page);
    await recordClicks(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/market`);
    await openMenu(page);
    const profile = page.getByRole('menuitem', { name: 'Profile' });
    await page.keyboard.press('ArrowDown');
    await expect(profile).toBeFocused();
    await page.keyboard.press('Control+Enter');
    // The press reached Profile's link with Ctrl held, and the app left the
    // browser to open it in a new tab.
    await expect.poll(() => lastClick(page)).toEqual({ href: '/profile', mod: true, prevented: false });
    await expect(page).toHaveURL(/\/market$/);
    // The menu stays for the next pick; focus did not drop to <body>.
    await expect(page.locator('#user-menu-panel')).toBeVisible();
    await expect(profile).toBeFocused();
  });

  test('Ctrl+click on Settings while on Settings opens a new tab and keeps the menu open', async ({ page }) => {
    await useJar(page);
    await recordClicks(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/settings`);
    await openMenu(page);
    const settings = page.getByRole('menuitem', { name: 'Settings' });
    await settings.click({ modifiers: ['ControlOrMeta'] });
    await expect.poll(() => lastClick(page)).toEqual({ href: '/settings', mod: true, prevented: false });
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.locator('#user-menu-panel')).toBeVisible();
    await expect(settings).toBeFocused();
  });

  test('a slow sign-out leaves a user who went on to the Database there, still typing', async ({ page }) => {
    await useJar(page, {
      write: async (p) => {
        if (p === '/api/auth/steam/logout') { await later(3000); return { status: 204, body: '' }; }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile`);
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Logout' }).click();
    // Nothing seems to happen yet: the user shuts the menu and moves on.
    await page.keyboard.press('Escape');
    await page.locator('nav a.nav-link[href="/db"]').click();
    const search = page.getByRole('searchbox', { name: 'Search items in catalogue' });
    await search.click({ timeout: 15_000 });
    await expect(page.locator('.sale-toast').filter({ hasText: 'Signed out' })).toBeVisible({ timeout: 8000 });
    await page.waitForTimeout(300);
    // The public page stays, and the box being typed in keeps focus.
    expect(new URL(page.url()).pathname).toBe('/db');
    await expect(search).toBeFocused();
    await expect(page.getByRole('button', { name: 'Sign in through Steam' })).toBeVisible();
  });
});
