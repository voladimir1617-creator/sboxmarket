// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 227b: the item page's Share button and recently-viewed rail.
// - Share clicked again while it showed "Copied" had the second "Copied" cut
//   short by the first copy's timer (the stall Share was fixed in pass 225).
// - An item that turned out not to exist stayed in the item page's
//   "Recently viewed" rail, a card that only ever led back to "Item not found".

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
// In-app navigation, as a link click does.
const goInApp = (page, path) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate')); }, path);

test.describe('pass227b · item page Share and recently viewed (real jar, writes stubbed)', () => {
  // Only a fixed price is "listed from": the item's own lowest figure also counts bids.
  for (const [sold, keep, said] of [
    ['by auction with a bid', ['bid'], /up for auction on SkinBox, bid \$2\.50$/],
    ['by auction with no bid', ['start'], /up for auction on SkinBox, starting bid \$2\.00$/],
    ['both ways, the bid lower', ['bid', 'fixed'], /listed from \$9\.00 on SkinBox$/],
    ['by nobody', [], /^[^—]+ on SkinBox$/],
  ]) {
    test(`Share says what is true of an item sold ${sold}`, async ({ page }) => {
      await useJar(page);
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'share', { value: async (d) => { window['shared'] = d.text; }, configurable: true });
      });
      await page.route('**/api/listings/item/1', async (r) => {
        const resp = await r.fetch();
        const base = (await resp.json())[0];
        const item = { ...base.item, lowestPrice: keep.length ? 2 : 0 };
        const auction = { ...base, item, id: 990001, listingType: 'AUCTION', price: 2, bidCount: 0, currentBid: null, expiresAt: Date.now() + 86400000 };
        const rows = { bid: { ...auction, bidCount: 1, currentBid: 2.5 }, start: auction, fixed: { ...base, item, id: 990002, listingType: 'BUY_NOW', price: 9 } };
        await r.fulfill({ response: resp, json: keep.map((k) => rows[k]) });
      });
      await page.goto(`${JAR}/item/1`);
      if (keep.length) await expect(page.locator('.modal-listing-row').first()).toBeVisible({ timeout: 20_000 });
      await page.locator('button[title="Share this item"]').click({ timeout: 20_000 });
      await expect.poll(() => page.evaluate(() => window['shared'])).toMatch(said);
    });
  }

  test('Share clicked again while it shows Copied keeps Copied for the second copy', async ({ page }) => {
    await useJar(page);
    // A clipboard that always takes the link, and no native share sheet.
    await page.addInitScript(() => {
      try { Object.defineProperty(navigator, 'share', { value: undefined, configurable: true }); } catch (_) {}
      try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} }, configurable: true }); } catch (_) {}
    });
    await page.goto(`${JAR}/item/1`);
    const share = page.locator('button[title="Share this item"]');
    await share.click({ timeout: 20_000 });
    await expect(share).toHaveText('Copied');
    await page.waitForTimeout(1000);
    await share.click();
    // 1.9s after the first copy, 0.9s after the second: still Copied.
    await page.waitForTimeout(900);
    await expect(share).toHaveText('Copied', { timeout: 100 });
    // ...and it does go back to Share, icon included.
    await expect(share).toHaveText(/share\s*Share/, { timeout: 3000 });
  });

  test('an item that turned out not to exist leaves the item page Recently viewed rail', async ({ page }) => {
    await useJar(page);
    await page.addInitScript(() => {
      try {
        if (sessionStorage.getItem('seeded227b')) return;
        sessionStorage.setItem('seeded227b', '1');
        const now = Date.now();
        const rows = [{ id: 987654, name: 'Retired Test Hat', category: 'Hats', viewedAt: now }]
          .concat([1, 2, 3, 4].map((id) => ({ id, name: 'Seen item ' + id, category: 'Hats', viewedAt: now - id })));
        localStorage.setItem('sb_recently_viewed', JSON.stringify(rows));
      } catch (_) {}
    });
    await page.goto(`${JAR}/item/987654`);
    await expect(page.getByTestId('item-not-found')).toBeVisible({ timeout: 20_000 });
    await goInApp(page, '/item/5');
    const rail = page.locator('section.recently-viewed');
    await expect(rail).toBeVisible({ timeout: 20_000 });
    await expect(rail.locator('a[href="/item/1"]')).toBeVisible();
    await expect(rail.locator('a[href="/item/987654"]')).toHaveCount(0);
  });
});
