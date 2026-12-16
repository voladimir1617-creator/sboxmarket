// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 247 (C): the public stall's listing filters.
// - The no-match heading quoted the search box as typed: outer spaces and a
//   zero-width character showed inside the quotes, though the search ran without them.
// - The seller's own empty stall told them "This seller has no active listings".
// - Back from a listing that has sold or been taken down since left keyboard
//   focus on <body> instead of in the stall's grid.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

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
const stallBox = (page) => page.getByRole('searchbox', { name: 'Filter stall by item name or category' });

test.describe('pass247c · stall listing filters (real jar, writes stubbed)', () => {
  test('no-match heading quotes the search as it ran, without outer spaces or zero-width characters', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/stall/2`);
    await stallBox(page).fill('  zzqx​  ');
    await expect(page.getByRole('heading', { level: 2, name: /^No listings match/ }))
      .toHaveText('No listings match "zzqx" in this stall.', { timeout: 20_000 });
    await page.getByRole('group', { name: 'Rarity' }).getByRole('button', { name: /^Limited/ }).click();
    await expect(page.getByRole('heading', { level: 2, name: /^No Limited listings match/ }))
      .toHaveText('No Limited listings match "zzqx".');
  });

  test('the seller on their own empty stall is not told "This seller has no active listings"', async ({ page }) => {
    await useJar(page, {
      read: async (p, req, r) => {
        if (p !== '/api/listings/stall/2') return null;
        const stall = await (await r.fetch()).json();
        return json({ ...stall, listings: [], count: 0, away: false, awayCount: 0, awayUntil: null });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await expect(page.getByRole('heading', { level: 2, name: 'You have no listings on show to buyers right now.' }))
      .toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('This seller has no active listings right now.')).toHaveCount(0);
  });

  test('Back from a listing that is gone since focuses the card now in its place', async ({ page }) => {
    let gone = null;
    await useJar(page, {
      read: async (p, req, r) => {
        if (p !== '/api/listings/stall/2' || gone == null) return null;
        const stall = await (await r.fetch()).json();
        const listings = stall.listings.filter((l) => l.id !== gone);
        return json({ ...stall, listings, count: listings.length });
      },
    });
    await page.goto(`${JAR}/stall/2`);
    const cards = page.locator('#main .listing-grid .grid-card-link');
    await expect(cards).toHaveCount(12, { timeout: 20_000 });
    const next = await cards.nth(4).getAttribute('href');
    const opened = await cards.nth(3).getAttribute('href');
    gone = Number(new URL(opened || '', JAR).searchParams.get('listing'));
    await cards.nth(3).click();
    await page.waitForURL(/\/item\//);
    await page.goBack();
    await expect(cards).toHaveCount(11, { timeout: 20_000 });
    // The card that moved up into the opened one's place, not <body>.
    await expect(page.locator(`#main .listing-grid .grid-card-link[href="${next}"]`)).toBeFocused({ timeout: 5000 });
  });
});
