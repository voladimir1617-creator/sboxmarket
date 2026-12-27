// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 221c: the stall's opened review list and the Database's place
// are kept across Back; the seller's own empty review card.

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

const reviews = (n) => Array.from({ length: n }, (_, i) => ({
  id: 5000 + i, mine: false, toUserId: 2, tradeId: 9000 + i, rating: (i % 5) + 1,
  comment: `Review ${i}`, fromDisplayName: `buyer${i}`, itemName: 'Wizard Hat',
  createdAt: Date.now() - i * 86400000, editedAt: null, sellerReply: null, helpfulCount: 0, viewerHasVoted: false,
}));

test.describe('pass221c · stall reviews "Show all" across Back (phone, real jar, reviews stubbed)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('Back from a link below the opened review list keeps it open and lands where the user was', async ({ page }) => {
    await useJar(page, { read: (p) => (p === '/api/reviews/user/2' ? json(reviews(24)) : null) });
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /Show all 24 reviews/ }).click({ timeout: 20_000 });
    await expect(page.locator('.stall-review')).toHaveCount(24);
    const link = page.getByRole('link', { name: 'Open the catalogue' });
    await link.scrollIntoViewIfNeeded();
    const before = await link.boundingBox();
    await link.click();
    await expect(page).toHaveURL(/\/db/);
    await page.goBack();
    await expect(page).toHaveURL(/\/stall\/2/);
    await expect(page.getByRole('button', { name: /Collapse to 10/ })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.stall-review')).toHaveCount(24);
    // Within a few pixels: sub-pixel layout can round either way.
    await expect.poll(async () => Math.abs(((await link.boundingBox())?.y ?? -9999) - (before?.y ?? 0)), { timeout: 5000 })
      .toBeLessThanOrEqual(4);
  });

  test('a Back pressed before the next page is drawn lands there too', async ({ page }) => {
    await useJar(page, { read: (p) => (p === '/api/reviews/user/2' ? json(reviews(24)) : null) });
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /Show all 24 reviews/ }).click({ timeout: 20_000 });
    await expect(page.locator('.stall-review')).toHaveCount(24);
    const link = page.getByRole('link', { name: 'Open the catalogue' });
    await link.scrollIntoViewIfNeeded();
    const before = await link.boundingBox();
    const again = page.waitForResponse(`${JAR}/api/reviews/user/2`);
    await link.evaluate((a) => { a.click(); window.history.back(); });
    await again;
    await expect(page).toHaveURL(/\/stall\/2/);
    await expect(page.locator('.stall-review')).toHaveCount(24);
    await expect.poll(async () => Math.abs(((await link.boundingBox())?.y ?? -9999) - (before?.y ?? 0)), { timeout: 5000 })
      .toBeLessThanOrEqual(4);
  });
});

test.describe('pass221c · Database Back to the list on a desktop (real jar, read-only)', () => {
  test('Back from an item opened low in the list lands on that row again', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db?rarity=Standard&sort=most_traded`);
    const row = page.locator('a.db-name').nth(12);
    await row.scrollIntoViewIfNeeded({ timeout: 20_000 });
    const name = await row.innerText();
    const before = await row.boundingBox();
    expect(before?.y).toBeGreaterThan(100);
    await row.click();
    await expect(page.locator('h1.modal-name')).toHaveText(name, { timeout: 15_000 });
    await page.goBack();
    const again = page.locator('a.db-name', { hasText: name }).first();
    await expect(again).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => Math.round((await again.boundingBox())?.y ?? -9999), { timeout: 5000 })
      .toBe(Math.round(before?.y ?? 0));
  });
});

test.describe('pass221c · the seller on their own stall with no reviews (real jar, writes stubbed)', () => {
  test('the empty Reviews card does not tell the seller to wait for their first purchase', async ({ page }) => {
    await useJar(page, { read: (p) => (p === '/api/reviews/user/2' ? json([]) : null) });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await expect(page.getByRole('heading', { level: 3, name: 'No reviews yet' })).toBeVisible({ timeout: 20_000 });
    const card = page.locator('.stall-trust-empty');
    await expect(card).toContainText('Reviews appear here once buyers complete a trade with you');
    await expect(card).not.toContainText('first purchase');
  });
});
