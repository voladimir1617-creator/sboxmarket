// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 242 (D): the Loadout Lab's single loadout view.
// - A loadout by a blank (U+3164-only) Steam name read "By ㅤ", naming no one.
// - ✎ Rename pressed again while its box was open put the old name back over
//   what had been typed.
// - Back from a slot's item kept its place in the loadout's history entry: a
//   later Back to the loadout (or a reload) jumped down to that slot again and
//   focused its item.
// - "Browse all public loadouts" on the doesn't-exist notice dropped focus to
//   <body>, where "Browse public loadouts" on the not-found panel focuses Discover.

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
  return a && a !== document.body ? (a.getAttribute('aria-label') || a.textContent || '').trim() : null;
});
// A loadout user 3 owns (stubbed read).
const OWNED = { loadout: { id: 92421, ownerUserId: 3, ownerName: 'PixelPusher', name: 'Night set', visibility: 'PRIVATE', favorites: 0, totalValue: 0 }, slots: [], favorited: false, currentTotal: 0 };

test.describe('pass242d · single loadout view (real jar, writes stubbed)', () => {
  test('a loadout by a blank Steam name says By anon, not By ㅤ', async ({ page }) => {
    await useJar(page, {
      read: async (p, req, r) => {
        if (p !== '/api/loadouts/2') return null;
        const body = await (await r.fetch()).json();
        body.loadout.ownerName = 'ㅤ';
        return json(body);
      },
    });
    await page.goto(`${JAR}/loadout/2`);
    const row = page.locator('.loadout-action-row');
    await expect(row).toContainText('By ', { timeout: 20_000 });
    await expect(row).toContainText('By anon');
  });

  test('✎ Rename pressed again while its box is open keeps the typed name and goes to the box', async ({ page }) => {
    await useJar(page, { read: (p) => (p === '/api/loadouts/92421' ? json(OWNED) : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/92421`);
    const rename = page.getByRole('button', { name: /Rename/ });
    await rename.click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await box.fill('Night set v2');
    await rename.click();
    await expect(box).toHaveValue('Night set v2');
    await expect(box).toBeFocused();
  });

  test('Back from a slot item, then the list, then Back again: no jump to that slot', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/loadout/2`);
    const link = page.locator('.loadout-slot-name a').nth(6);
    const name = (await link.innerText({ timeout: 20_000 })).trim();
    await link.click();
    await expect(page).toHaveURL(/\/item\//);
    await page.goBack();
    await expect.poll(() => focused(page), { timeout: 10_000 }).toBe(name);
    await page.getByRole('button', { name: /Back$/ }).click();
    await expect(page.locator('.loadout-card').first()).toBeVisible({ timeout: 10_000 });
    await page.goBack();
    await expect(page.locator('.loadout-grid')).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(600);
    expect(await focused(page)).not.toBe(name);
  });

  test('"Browse all public loadouts" on the doesn\'t-exist notice focuses the Discover tab', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/loadout/987654`);
    const link = page.getByRole('link', { name: 'Browse all public loadouts', exact: true });
    await link.click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/loadout$/);
    await expect(page.getByRole('tab', { name: 'Discover' })).toBeFocused();
  });
});
