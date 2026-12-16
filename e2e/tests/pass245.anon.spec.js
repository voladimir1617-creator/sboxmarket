// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 245: Profile > Reviews, the Given rows and the Pending list.
// A seller named only by invisible characters showed a blank name on the
// Given row, its Edit/Delete labels and its toasts, and on the Pending row's
// "Sold by" link. A failed Save changes or Delete said only the server's
// words, not what failed. "Check N pending reviews" dropped focus to the page.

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

const BLANK = '​⁠';
// Buyer 3's Given list (one review of seller 2) and Pending list.
function reviewReads({ given = [], pending = [] } = {}) {
  return (p) => {
    if (p === '/api/reviews/mine') return json(typeof given === 'function' ? given() : given);
    if (p === '/api/reviews/pending') return json({ count: pending.length, items: pending });
    return null;
  };
}
const givenRow = (toUserName) => ({ id: 9245, tradeId: 7245, toUserId: 2, toUserName, rating: 4,
  comment: 'Quick trade', itemName: 'Test crate', createdAt: Date.now() - 3600_000 });

test.describe('pass245 · Profile Reviews Given and Pending (real jar, writes stubbed)', () => {
  test('a Given row for a seller named only by invisible characters reads as seller #N', async ({ page }) => {
    await useJar(page, { read: reviewReads({ given: [givenRow(BLANK)] }) });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/reviews?view=given`);
    await expect(page.getByRole('link', { name: 'about seller #2', exact: true })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Edit your review of seller #2', exact: true }).click();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.locator('.sale-toast').first()).toContainText('★★★★☆ review updated.');
    await expect(page.locator('.sale-toast').first()).not.toContainText('@');
  });

  test('deleting a Given review of an invisible-named seller says "Review deleted."', async ({ page }) => {
    let deleted = false;
    await useJar(page, {
      read: reviewReads({ given: () => (deleted ? [] : [givenRow(BLANK)]) }),
      write: (p, req) => { if (p === '/api/reviews/9245' && req.method() === 'DELETE') deleted = true; return json({ ok: true }); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/reviews?view=given`);
    await page.getByRole('button', { name: 'Delete your review of seller #2', exact: true }).click({ timeout: 20_000 });
    await expect(page.locator('.sale-toast').first()).toHaveText(/Review deleted\./);
    await expect(page.locator('.sale-toast').first()).not.toContainText('@');
  });

  test('a failed Save changes or Delete names what failed', async ({ page }) => {
    await useJar(page, {
      read: reviewReads({ given: [givenRow('AtlasTrades')] }),
      write: () => json({ error: 'Review window closed', code: 'REVIEW_LOCKED' }, 409),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/reviews?view=given`);
    await page.getByRole('button', { name: 'Edit your review of AtlasTrades', exact: true }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.locator('.sale-toast', { hasText: 'Could not update your review of @AtlasTrades. Review window closed' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Delete your review of AtlasTrades', exact: true }).click();
    await expect(page.locator('.sale-toast', { hasText: 'Could not delete your review of @AtlasTrades. Review window closed' })).toBeVisible();
  });

  test('a Pending row for a seller named only by invisible characters reads as user #N', async ({ page }) => {
    await useJar(page, { read: reviewReads({ pending: [{ tradeId: 7246, settledAt: Date.now() - 86_400_000, itemName: 'Test crate', sellerUserId: 2, sellerName: BLANK }] }) });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/reviews?view=pending`);
    await expect(page.getByRole('link', { name: 'user #2', exact: true })).toHaveAttribute('href', '/stall/2', { timeout: 20_000 });
  });

  test('"Check 1 pending review" moves focus to the Pending tab', async ({ page }) => {
    await useJar(page, { read: reviewReads({ given: [], pending: [{ tradeId: 7246, settledAt: Date.now() - 86_400_000, itemName: 'Test crate', sellerUserId: 2, sellerName: 'AtlasTrades' }] }) });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/reviews?view=given`);
    await page.getByRole('button', { name: 'Check 1 pending review', exact: true }).click({ timeout: 20_000 });
    await expect(page.getByRole('link', { name: 'AtlasTrades', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: /^Pending/ })).toBeFocused();
  });
});
