// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 243d: header links and the phone tab bar. The logo did not
// mark the home page as current, and on a Profile tab such as Reviews the
// Profile link claimed to be the page shown.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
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
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    return r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
// The page's own scroller: the full-page panel on /db, the window elsewhere.
const scrolled = (page) => page.evaluate(() => {
  const bd = document.getElementById('main')?.closest('.modal-backdrop');
  return Math.max(bd ? bd.scrollTop : 0, window.scrollY, document.querySelector('.layout')?.scrollTop || 0);
});
async function scrollDown(page) {
  await page.mouse.move(600, 500);
  await expect.poll(async () => { await page.mouse.wheel(0, 900); return scrolled(page); }, { timeout: 10_000 }).toBeGreaterThan(300);
}

test.describe('pass243d · header links and the phone tab bar (real jar, writes stubbed)', () => {
  test('the logo marks the home page as the current page, and only there', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/`);
    const logo = page.getByRole('link', { name: /home$/ }).first();
    await expect(logo).toHaveAttribute('aria-current', 'page', { timeout: 20_000 });
    await page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Database', exact: true }).click();
    await expect(page).toHaveURL(/\/db$/);
    await expect(logo).not.toHaveAttribute('aria-current', /.+/);
  });

  test('phone: on Profile > Reviews the Profile tab and menu item are current, not the page shown', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await useJar(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/reviews`);
    await expect(page).toHaveTitle(/Reviews/, { timeout: 20_000 });
    const tab = page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('link', { name: 'Profile', exact: true });
    await expect(tab).toHaveAttribute('aria-current', 'true');
    await page.getByRole('button', { name: /^User menu/ }).click();
    await expect(page.getByRole('menuitem', { name: 'Profile' })).toHaveAttribute('aria-current', 'true');
    await page.keyboard.press('Escape');
    // Its own page still reads as the page.
    await tab.click();
    await expect(page).toHaveURL(/\/profile$/);
    await expect(tab).toHaveAttribute('aria-current', 'page');
  });
});
