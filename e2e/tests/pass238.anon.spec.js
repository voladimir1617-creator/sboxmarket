// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 238: the market's top bar. Down/Up on the closed Sort chip did
// nothing, a page the filters emptied (more pages left) read "0+ items
// found", and the no-search empty state asked for "a broader search".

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
    const body = await read(u.pathname, req, r, u);
    return body ? r.fulfill(body) : r.fallback();
  });
}

test.describe('pass238 · market Sort chip keyboard (real jar)', () => {
  test('Down on the closed Sort chip opens the list on the sort in use', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market?sort=newest`);
    const chip = page.getByRole('button', { name: 'Sort listings' });
    await expect(chip).toBeVisible({ timeout: 20_000 });
    await chip.focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('.sort-picker-panel')).toBeVisible();
    await expect(chip).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('option', { name: /Newest first/ })).toBeFocused();
    // The list's own arrows still step from there.
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('option', { name: /Most traded/ })).toBeFocused();
  });

  test('Up on the closed Sort chip opens it too, and Escape gives the chip back', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    const chip = page.getByRole('button', { name: 'Sort listings' });
    await expect(chip).toBeVisible({ timeout: 20_000 });
    await chip.focus();
    await page.keyboard.press('ArrowUp');
    await expect(page.getByRole('option', { name: /Price: High to Low/ })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('.sort-picker-panel')).toHaveCount(0);
    await expect(chip).toBeFocused();
  });
});

test.describe('pass238 · market result count and empty-state wording', () => {
  // Hide mine was a browser-side filter: 100 rows of the viewer's own emptied
  // the page. The server leaves them out now, so page 1 is other sellers' rows.
  test('Hide mine asks the server, so a full page of my own listings hides nobody else\'s', async ({ page }) => {
    const row = (n, seller) => ({
      id: 93000 + n, price: 1 + n / 100, status: 'ACTIVE', listingType: 'BUY_NOW', condition: 'Factory New',
      sellerName: 'Pass238 Seller', sellerUserId: seller, listedAt: Date.now() - n * 1000,
      item: { id: 83000 + n, name: `Pass238 Item ${n}`, category: 'Hats', rarity: 'Standard', supply: 1, totalSold: 0, viewCount: 0, lowestPrice: 1 + n / 100, isListed: true, createdAt: Date.now() },
    });
    await useJar(page, {
      // The viewer's own 100 rows come first; two other sellers' rows follow them.
      read: (p, req, r, u) => (p === '/api/listings'
        ? json(u.searchParams.get('hideMine') === '1' ? [row(201, 3), row(202, 3)] : Array.from({ length: 100 }, (_, i) => row(i, 2)))
        : null),
    });
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
    await page.goto(`${JAR}/market`);
    const meta = page.locator('.results-meta').first();
    await expect(meta).toHaveText(/^100\+ items found/, { timeout: 20_000 });
    const hide = page.getByRole('button', { name: 'Hide mine' });
    await hide.click();
    await expect(meta).toHaveText(/^2 items found/);
    await expect(page.locator('.listing-grid .grid-card-link')).toHaveCount(2);
    await expect(page.getByRole('heading', { name: 'No matches on this page' })).toHaveCount(0);
    // None of the viewer's rows is loaded now; the button stays to undo it.
    await expect(hide).toHaveAttribute('aria-pressed', 'true');
    await hide.click();
    await expect(meta).toHaveText(/^100\+ items found/);
  });

  test('an empty grid with no search typed does not ask for a broader search (real jar)', async ({ page }) => {
    await useJar(page);
    // No seeded listing has a Steam price, so "at least 50% off" matches none.
    await page.goto(`${JAR}/market?discount=50`);
    const empty = page.getByTestId('market-empty');
    await expect(empty).toHaveText('No listings match your filters', { timeout: 20_000 });
    const sub = page.locator('.empty-state .empty-state-sub').first();
    await expect(sub).toContainText('Clear the filters');
    await expect(sub).not.toContainText('search');
  });
});
