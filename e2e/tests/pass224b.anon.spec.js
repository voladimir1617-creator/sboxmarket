// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 224b: the market's empty-results state.
// - A search with a type or Deals/New filter on that hid every match said
//   'No listings for "crop" · Nobody is selling that right now' though the
//   item is on sale; removing the other filter's chip showed it.
// - With only toolbar filters on (Deals, New, Auctions only) the empty state
//   told the user to clear "the Deals, New, price, or discount filters": the
//   price and discount filters were never on, and Auctions only went unnamed.

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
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

// The demo "Vintage Design Crop Top" is a buy-now listing with no Steam price,
// so it is never a Deal and never an auction.
for (const [extra, chip] of [['deals=1', 'Remove Deals filter'], ['type=AUCTION', 'Remove listing-type filter: Auctions only']]) {
  test(`a search with ${extra} on does not say nobody sells what the other filter hid`, async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market?q=crop&${extra}`);
    const empty = page.getByTestId('market-empty');
    await expect(empty).toHaveText('No listings match your filters', { timeout: 20_000 });
    await expect(page.locator('.empty-state')).not.toContainText('Nobody is selling');
    // The listing was there all along.
    await page.getByRole('button', { name: chip }).click();
    await expect(page.locator('.listing-grid').getByText('Vintage Design Crop Top').first()).toBeVisible({ timeout: 15_000 });
  });
}

test('toolbar filters alone: the empty state names the filters that are on', async ({ page }) => {
  await useJar(page);
  await page.goto(`${JAR}/market?deals=1&type=AUCTION`);
  await expect(page.getByTestId('market-empty')).toHaveText('No listings match your filters', { timeout: 20_000 });
  await expect(page.locator('.empty-state-sub')).toHaveText('Try clearing the Auctions only or Deals filters to broaden the view.');
});
