// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 241: the Loadout Lab Discover page outside its cards.
//  - Escape in the Discover search box did nothing, though Escape clears the
//    Database, Help and FAQ search boxes; a no-match search stayed on screen.
//  - The empty Discover page's "Create the first loadout", pressed with
//    + Create's name box already open, switched to My Loadouts and dropped
//    focus to <body> instead of going to that name box.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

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
const focused = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return a ? (a.getAttribute('aria-label') || a.tagName) : '';
});

test.describe('pass241 · Loadout Lab Discover (real jar, writes stubbed)', () => {
  test('Escape in the Discover search box clears a no-match search', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/loadout`);
    const box = page.getByRole('textbox', { name: 'Search public loadouts' });
    await expect(page.locator('.loadout-card').first()).toBeVisible({ timeout: 20_000 });
    await box.fill('zzqq-pass241');
    await expect(page.getByRole('heading', { name: /No loadouts match/ })).toBeVisible();
    await expect(page).toHaveURL(/[?&]q=zzqq-pass241/);
    await box.press('Escape');
    await expect(box).toHaveValue('');
    await expect(box).toBeFocused();
    // The whole list is back, and the address no longer carries the search.
    await expect(page.getByRole('heading', { name: /No loadouts match/ })).toHaveCount(0);
    await expect(page.locator('.loadout-card').first()).toBeVisible();
    await expect(page).not.toHaveURL(/[?&]q=/);
    // Still on the Loadout Lab: Escape did not leave the page.
    await expect(page).toHaveURL(/\/loadout$/);
  });

  test('empty Discover: "Create the first loadout" with + Create open focuses the name box', async ({ page }) => {
    await useJar(page, {
      // An empty platform: no public loadouts to discover.
      read: (p) => (p === '/api/loadouts/discover' ? json([]) : null),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout`);
    const cta = page.getByRole('button', { name: 'Create the first loadout' });
    await expect(cta).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: '+ Create' }).click();
    const name = page.getByRole('textbox', { name: 'New loadout name' });
    await expect(name).toBeFocused();
    await name.fill('Pass241 kit');
    await cta.click();
    await expect(page.getByRole('tab', { name: 'My Loadouts' })).toHaveAttribute('aria-selected', 'true');
    // The open box keeps what was typed and takes focus, instead of <body>.
    await expect(name).toHaveValue('Pass241 kit');
    await expect.poll(() => focused(page)).toBe('New loadout name');
  });
});
