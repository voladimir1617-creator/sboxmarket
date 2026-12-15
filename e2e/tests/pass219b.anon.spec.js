// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 219b: Loadout Lab Discover search with invisible characters,
// and Generate / Favorite / Public stuck busy on another loadout.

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
// In-app navigation, as a link does (a bell row, Back / Forward).
const go = (page, path) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate', { state: {} })); }, path);

test.describe('pass219b · Discover search with zero-width characters (real jar)', () => {
  test('a loadout name pasted with a trailing zero-width space still finds it', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/loadout`);
    const box = page.getByLabel('Search public loadouts');
    await expect(page.locator('.loadout-card').first()).toBeVisible({ timeout: 20_000 });
    await box.fill('Plague​');
    await expect(page).toHaveURL(/[?&]q=Plague(&|$)/, { timeout: 8000 });
    await expect(page.locator('.loadout-card-name', { hasText: 'Plague Doctor' })).toBeVisible();
    await expect(page.getByText(/No loadouts match/)).toHaveCount(0);
  });

  test('a search of only invisible characters lists every public loadout', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/loadout`);
    await expect(page.locator('.loadout-card').first()).toBeVisible({ timeout: 20_000 });
    const all = await page.locator('.loadout-card').count();
    await page.getByLabel('Search public loadouts').fill('​⁠');
    await page.waitForTimeout(900);
    await expect(page.getByText(/No loadouts match/)).toHaveCount(0);
    await expect(page.locator('.loadout-card')).toHaveCount(all);
    expect(new URL(page.url()).searchParams.get('q')).toBeNull();
  });
});

test.describe('pass219b · a slow save on one loadout leaves another one usable (real jar, writes stubbed)', () => {
  test('Generate still running on one loadout: another owned loadout says Generate and generates', async ({ page }) => {
    const owned = (id, name) => json({
      loadout: { id, ownerUserId: 2, ownerName: 'AtlasTrades', name, visibility: 'PRIVATE', totalValue: 0, favorites: 0 },
      slots: [], favorited: false,
    });
    const sent = [];
    await useJar(page, {
      read: (p) => (p === '/api/loadouts/9101' ? owned(9101, 'First kit') : p === '/api/loadouts/9102' ? owned(9102, 'Second kit') : null),
      write: async (p) => { sent.push(p); if (p === '/api/loadouts/9101/generate') await later(4000); return json({ ok: true }); },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/loadout/9101`);
    await page.getByRole('button', { name: 'Generate', exact: true }).click({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Generating…' })).toBeVisible();
    await go(page, '/loadout/9102');
    await expect(page.getByRole('heading', { name: 'Second kit' }).or(page.getByText('Second kit').first())).toBeVisible({ timeout: 8000 });
    const gen = page.getByRole('button', { name: 'Generate', exact: true });
    await expect(gen).toBeVisible({ timeout: 2000 });
    await expect(gen).not.toHaveAttribute('aria-disabled', 'true');
    await gen.click();
    await expect.poll(() => sent.includes('/api/loadouts/9102/generate'), { timeout: 2000 }).toBe(true);
  });

  test('Favorite still saving on one loadout: the next loadout opened can be favorited', async ({ page }) => {
    const sent = [];
    await useJar(page, {
      write: async (p) => {
        sent.push(p);
        if (p === '/api/loadouts/1/favorite') await later(4000);
        return json({ favorited: true, favorites: 9 });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/loadout/1`);
    await page.getByRole('button', { name: /^♡ Favorite$|^♥ Favorited$/ }).click({ timeout: 20_000 });
    await go(page, '/loadout/2');
    await expect(page.getByText('Cybernetic Drifter').first()).toBeVisible({ timeout: 8000 });
    const fav = page.getByRole('button', { name: /^♡ Favorite$|^♥ Favorited$/ });
    await expect(fav).not.toHaveAttribute('aria-disabled', 'true', { timeout: 2000 });
    await fav.click();
    await expect.poll(() => sent.includes('/api/loadouts/2/favorite'), { timeout: 2000 }).toBe(true);
  });
});
