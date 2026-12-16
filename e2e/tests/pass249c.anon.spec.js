// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 249c: the market's Load more and view toggle.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

const IMG = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>');
const listing = (id, name, category = 'Shirts', extra = {}) => ({
  id, price: 2 + (id % 7), sellerName: 'dave', sellerUserId: 9, status: 'ACTIVE', listingType: 'BUY_NOW',
  listedAt: Date.now() - 10 * 86_400_000,
  item: { id, name, category, rarity: 'Standard', imageUrl: IMG, lowestPrice: 2 }, ...extra,
});

// Real jar for reads; /api/listings is answered by `listings`, every write is stubbed.
async function useJar(page, listings) {
  await page.addInitScript(() => {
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
    if (u.pathname === '/api/listings') return r.fulfill(listings(u.searchParams));
    return r.fallback();
  });
}

test.describe('pass249c · market Load more (real jar, listings stubbed)', () => {
  test('Load more after a failed category change loads that category from its first row, not appended to the old rows', async ({ page }) => {
    const asked = [];
    let hatsDown = true;
    await useJar(page, (q) => {
      const off = Number(q.get('offset') || 0);
      if (q.get('category') === 'Hats') {
        asked.push(off);
        if (off === 0 && hatsDown) { hatsDown = false; return json({ error: 'down' }, 500); }
        return json(Array.from({ length: 30 }, (_, i) => listing(5000 + off + i, `Pass Cap ${off + i}`, 'Hats')));
      }
      return json(Array.from({ length: 100 }, (_, i) => listing(1000 + off + i, `Pass Shirt ${off + i}`)));
    });
    await page.goto(`${JAR}/market`);
    await expect(page.getByRole('link', { name: /^Pass Shirt 0,/ })).toBeVisible({ timeout: 20_000 });
    await page.locator('.csfloat-subnav-tab', { hasText: /^Hats$/ }).click();
    await expect(page.getByTestId('market-stale-warning')).toBeVisible();
    await page.getByRole('button', { name: /Load more/ }).click();
    // The Hats grid starts at its first row, with no Shirts left over from the old filter.
    await expect(page.getByRole('link', { name: /^Pass Cap 0,/ })).toBeVisible();
    // Focus lands on the new grid's first card, not <body>.
    await expect(page.locator('.grid-card-link').first()).toBeFocused();
    await expect(page.getByRole('link', { name: /^Pass Shirt / })).toHaveCount(0);
    await expect(page.locator('.results-meta')).toHaveText('30 items found in Hats');
    expect(asked).not.toContain(75);
    await expect(page.getByTestId('market-stale-warning')).toHaveCount(0);
  });

  test('a last page with nothing matching lands focus on the empty state, not the page body', async ({ page }) => {
    await useJar(page, (q) => {
      const off = Number(q.get('offset') || 0);
      if (off === 0) return json(Array.from({ length: 100 }, (_, i) => listing(1000 + i, `Old Shirt ${i}`)));
      return json({ items: Array.from({ length: 20 }, (_, i) => listing(1000 + off + i, `Old Shirt ${off + i}`)), total: 120 });
    });
    // "New" keeps only rows listed in the last day: none of these are.
    await page.goto(`${JAR}/market?new=1`);
    const more = page.getByRole('button', { name: /Load more/ });
    await expect(more).toBeVisible({ timeout: 20_000 });
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('market-empty')).toBeVisible();
    await expect(more).toHaveCount(0);
    await expect(page.locator('.empty-state-actions').getByRole('button', { name: 'Clear Filters' })).toBeFocused();
  });

  test('the icon-only Grid and Table view buttons say what they are on hover', async ({ page }) => {
    await useJar(page, () => json(Array.from({ length: 3 }, (_, i) => listing(1000 + i, `Pass Shirt ${i}`))));
    await page.goto(`${JAR}/market`);
    await expect(page.getByRole('link', { name: /^Pass Shirt 0,/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Grid view' })).toHaveAttribute('title', 'Grid view');
    await expect(page.getByRole('button', { name: 'Table view' })).toHaveAttribute('title', 'Table view');
  });
});
