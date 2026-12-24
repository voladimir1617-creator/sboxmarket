// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 218b: the away-seller stall said listings were hidden when away
// mode hid none, and sent buyers to watchlist items it does not show; a
// redirected /loadout/:id said a private loadout "doesn't exist".

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null } = {}) {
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
    const body = await read(u.pathname, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
// The real stall 2 (AtlasTrades), as the server answers it once the seller is away.
const awayStall = (patch) => async (p, r) => {
  if (p !== '/api/listings/stall/2') return null;
  const res = await r.fetch();
  const stall = await res.json();
  return json(Object.assign(stall, { away: true, awayUntil: Date.now() + 30 * 86400000 }, patch(stall)));
};

test.describe('pass218b · away stall and private loadout wording (real jar, writes stubbed)', () => {
  test('an away seller whose listings still show is not said to have them hidden', async ({ page }) => {
    // A return date set with nothing for away mode to hide: awayCount 0, listings on show.
    await useJar(page, { read: awayStall(() => ({ awayCount: 0 })) });
    await page.goto(`${JAR}/stall/2`);
    const sub = page.locator('.stall-away-sub');
    await expect(sub).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.stall-away-title')).toContainText(/Seller is away · back /);
    await expect(sub).toContainText('buyers can still review past trades');
    await expect(sub).not.toContainText(/hidden/);
  });

  test('an away stall with everything hidden does not send buyers to watchlist what it does not show', async ({ page }) => {
    await useJar(page, { read: awayStall((s) => ({ awayCount: s.count || 12, count: 0, listings: [] })) });
    await page.goto(`${JAR}/stall/2`);
    await expect(page.locator('.stall-away-sub')).toContainText(/listings? (is|are) temporarily hidden/, { timeout: 20_000 });
    const empty = page.locator('.empty-inline [role="heading"]');
    await expect(empty).toBeVisible();
    await expect(empty).not.toContainText(/watchlist|soon/);
    await expect(empty).toContainText(/away/);
  });

  test('an unknown /loadout/:id says the loadout may be private, not only missing', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/loadout/99999`);
    await expect(page.getByRole('heading', { name: 'Loadout not found' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Loadout #99999 doesn.t exist or is private/)).toBeVisible();
  });
});
