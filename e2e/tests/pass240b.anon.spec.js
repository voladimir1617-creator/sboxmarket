// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 240 (B): another user's stall (the public profile page).
// - A reviewer whose Steam name is only invisible characters left the review
//   row unsigned, and its Helpful button read "review by ㅤ".
// - A failed Helpful vote toasted the bare server reason ("Review not found"),
//   not that the vote failed or on whose review.
// - Back from a listing opened off the stall left keyboard focus on <body>.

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

const NOW = Date.now();
const REVIEWS = [
  { id: 9101, rating: 5, comment: 'Fast and friendly.', fromDisplayName: 'ㅤ', createdAt: NOW - 86400000, helpfulCount: 2, viewerHasVoted: false, mine: false, itemName: 'Sports Bandage' },
  { id: 9102, rating: 4, comment: 'All good.', fromDisplayName: 'buyer2', createdAt: NOW - 2 * 86400000, helpfulCount: 1, viewerHasVoted: false, mine: false, itemName: 'Sports Bandage' },
];
const reviewsRead = (p) => (p === '/api/reviews/user/2' ? json(REVIEWS) : null);

test.describe('pass240b · another user\'s stall (real jar, writes stubbed)', () => {
  test('a reviewer with an invisible-only Steam name is shown as Anonymous', async ({ page }) => {
    await useJar(page, { read: reviewsRead });
    await page.goto(`${JAR}/stall/2`);
    const row = page.locator('.stall-review').first();
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row.locator('.stall-review-from')).toHaveText('Anonymous');
    await expect(page.getByRole('button', { name: 'Helpful · 2 · review by Anonymous' })).toBeVisible();
  });

  test('a failed Helpful vote says it failed and on whose review', async ({ page }) => {
    await useJar(page, {
      read: reviewsRead,
      write: (p) => (p === '/api/reviews/9102/helpful'
        ? json({ error: 'Review not found', code: 'NOT_FOUND' }, 404)
        : json({ ok: true })),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    const vote = page.getByRole('button', { name: /^Helpful · 1 · review by buyer2$/ });
    await vote.click({ timeout: 20_000 });
    await expect(page.locator('.sale-toast').filter({ hasText: 'Review not found' }))
      .toContainText("Could not mark buyer2's review helpful. Review not found");
    await expect(vote).toHaveAttribute('aria-pressed', 'false');
  });

  test('Back from a listing opened off the stall focuses that listing again', async ({ page }) => {
    await useJar(page, { read: reviewsRead });
    await page.goto(`${JAR}/stall/2`);
    const links = page.locator('#main .info-modal-body a[href^="/item/"]');
    await expect(links.nth(1)).toBeVisible({ timeout: 20_000 });
    const href = await links.nth(1).getAttribute('href');
    await links.nth(1).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp('/item/'));
    await page.goBack();
    await expect(page).toHaveURL(/\/stall\/2/);
    await expect(page.locator(`#main .info-modal-body a[href="${href}"]`).first()).toBeFocused({ timeout: 10_000 });
  });
});
