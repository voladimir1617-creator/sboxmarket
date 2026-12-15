// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 235: the public loadout view's Clone, Favorite and Copy link.
// - A Clone that landed on the new copy left keyboard focus on <body> (the
//   Clone button is gone on the copy, which the viewer owns).
// - Signed out, the button read "♡ Favorite" but went to Steam's sign-in
//   page; Clone beside it says "Sign in to clone".
// - A double click on a Discover card's Copy link copied twice and stacked
//   two "Loadout link copied." toasts.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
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
    const body = await read(u.pathname, req, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
// The copy user 3 gets from a Clone (stubbed read: it starts PRIVATE).
const COPY = { loadout: { id: 92351, ownerUserId: 3, ownerName: 'PixelPusher', name: 'Plague Doctor (copy)', visibility: 'PRIVATE', favorites: 0, totalValue: 0 }, slots: [], favorited: false, currentTotal: 0 };

test.describe('pass235 · public loadout view (real jar, writes stubbed)', () => {
  test('Clone: keyboard focus lands on the new copy, not <body>', async ({ page }) => {
    await useJar(page, {
      read: (p) => (p === '/api/loadouts/92351' ? json(COPY) : null),
      write: async (p) => {
        if (p === '/api/loadouts/3/clone') { await later(300); return json({ ...COPY.loadout }); }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/3`);
    await page.getByRole('button', { name: /Clone$/ }).focus({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/loadout\/92351$/);
    await expect(page.getByRole('button', { name: /Rename/ })).toBeVisible();
    await expect.poll(() => page.evaluate(() => {
      const a = document.activeElement;
      return !!a && a !== document.body && !!a.closest('.info-modal, .modal-backdrop, main');
    })).toBe(true);
  });

  test('signed out, the Favorite button says it signs in, as Clone does', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/loadout/3`);
    await expect(page.getByRole('button', { name: /^Sign in to clone$/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: /^Sign in to favorite$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^♡ Favorite$/ })).toHaveCount(0);
  });

  test('Discover card: a double click on Copy link copies once, with one toast', async ({ page }) => {
    await page.addInitScript(() => {
      window.__copies = [];
      try {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t) => { window.__copies.push(t); return Promise.resolve(); } } });
      } catch (_) {}
    });
    await useJar(page);
    await page.goto(`${JAR}/loadout`);
    const copy = page.getByRole('button', { name: 'Copy link to Plague Doctor' });
    await copy.dblclick({ timeout: 20_000 });
    await expect(page.locator('.sale-toast', { hasText: 'Loadout link copied.' }).first()).toBeVisible();
    await page.waitForTimeout(400);
    await expect(page.locator('.sale-toast', { hasText: 'Loadout link copied.' })).toHaveCount(1);
    const { origin, copies } = await page.evaluate(() => ({ origin: location.origin, copies: window.__copies }));
    expect(copies).toEqual([`${origin}/loadout/3`]);
    // The card did not open either.
    await expect(page).toHaveURL(/\/loadout$/);
  });
});
