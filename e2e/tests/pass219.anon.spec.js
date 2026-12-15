// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 219: invisible characters in the Database search, and a market
// poll that answers after Load more appended a page.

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
    const body = await read(u.pathname, req, r, u);
    return body ? r.fulfill(body) : r.fallback();
  });
}

test.describe('pass219 · Database search ignores invisible characters (real jar)', () => {
  test('a pasted name with a trailing zero-width space still finds the item', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    const box = page.getByRole('searchbox', { name: 'Search items in catalogue' });
    await expect(page.locator('.db-row a.db-name').first()).toBeVisible({ timeout: 20_000 });
    await box.fill('Wizard Hat\u200B');
    await expect(page.locator('.db-meta')).toContainText(/^1 result/, { timeout: 8000 });
    await expect(page.locator('.db-row a.db-name', { hasText: /^Wizard Hat$/ })).toBeVisible({ timeout: 8000 });
    await expect(page.getByText('No items match your filters')).toHaveCount(0);
  });

  test('an invisible-only search is no search: the whole catalogue shows', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    await expect(page.locator('.db-row a.db-name').first()).toBeVisible({ timeout: 20_000 });
    const all = (await page.locator('.db-meta strong').first().innerText()).trim();
    await page.getByRole('searchbox', { name: 'Search items in catalogue' }).fill('\u200B\u3164');
    await page.waitForTimeout(1200);
    await expect(page.getByText('No items match your filters')).toHaveCount(0);
    await expect(page.locator('.db-meta strong').first()).toHaveText(all);
  });
});

test.describe('pass219 · market poll answering after Load more (listings stubbed)', () => {
  const row = (n) => ({
    id: 90000 + n, price: 1 + n / 100, status: 'ACTIVE', listingType: 'BUY_NOW', condition: 'Factory New',
    sellerName: 'AtlasTrades', sellerAvatar: 'AT', listedAt: Date.now(), bidCount: 0, hidden: false,
    item: { id: 80000 + n, name: `Pass219 Item ${n}`, category: 'Hats', rarity: 'Standard', supply: 1, totalSold: 0, viewCount: 0, lowestPrice: 1 + n / 100, isListed: true, createdAt: Date.now() },
  });
  const range = (a, b) => Array.from({ length: b - a }, (_, i) => row(a + i));

  test('a page-1 refresh that lands after Load more keeps the appended rows', async ({ page }) => {
    let slow = false;
    let polls = 0;
    await page.clock.install();
    await useJar(page, {
      read: async (p, req, r, u) => {
        if (p !== '/api/listings' || (u.searchParams.get('limit') && u.searchParams.get('limit') !== '100')) return null;
        const off = Number(u.searchParams.get('offset') || 0);
        if (off > 0) return json(range(off, 150));
        // The 30s poll answers late, after the Load more page.
        if (slow) { polls++; await later(2500); }
        return json(range(0, 100));
      },
    });
    await page.goto(`${JAR}/market`);
    const loadMore = page.getByRole('button', { name: /Load more/ });
    await expect(loadMore).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/^100\+ items found/)).toBeVisible();
    slow = true;
    await page.clock.fastForward(31_000);
    await expect.poll(() => polls, { timeout: 5000 }).toBe(1);
    await loadMore.click();
    await expect(page.getByText(/^150 items found/)).toBeVisible({ timeout: 5000 });
    await later(3500);
    await expect(page.getByText(/^150 items found/)).toBeVisible();
    await expect(loadMore).toHaveCount(0);
  });
});
