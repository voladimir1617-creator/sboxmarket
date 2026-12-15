// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 244: Profile > Reviews (Received) as the seller reading the
// reviews left for them. A reviewer whose name is only invisible characters
// showed a blank name, a Post reply of only invisible characters was sent
// (the server saves it as no reply, under a "Reply posted" toast), and a
// failed re-read after a reply swapped the whole list for an error card.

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

// Seller 2 (AtlasTrades) with one fresh review whose author name is given.
function reviewReads(fromDisplayName, { failAfterWrite = () => false } = {}) {
  const review = { id: 9244, toUserId: 2, rating: 5, comment: 'Smooth trade', itemName: 'Test crate',
    fromDisplayName, createdAt: Date.now() - 3600_000 };
  return (p) => {
    if (p === '/api/reviews/user/2') return failAfterWrite() ? json({ error: 'boom' }, 500) : json([review]);
    if (p === '/api/reviews/user/2/summary') return json({ count: 1, average: 5, histogram: [1, 0, 0, 0, 0] });
    if (p === '/api/reviews/pending') return json({ items: [] });
    return null;
  };
}
const replyWrite = (posts) => (p, req) => {
  if (p === '/api/reviews/9244/reply') {
    const reply = String(req.postDataJSON()?.reply || '');
    posts.push(reply);
    return json({ id: 9244, sellerReply: reply || null, sellerReplyAt: Date.now() });
  }
  return json({ ok: true });
};

test.describe('pass244 · Profile Reviews received (real jar, writes stubbed)', () => {
  test('a reviewer named only by invisible characters reads as Anonymous', async ({ page }) => {
    const posts = [];
    await useJar(page, { read: reviewReads('​⁠'), write: replyWrite(posts) });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/reviews`);
    await expect(page.locator('.stall-review-from')).toHaveText('Anonymous', { timeout: 20_000 });
    await page.getByRole('button', { name: "Reply to Anonymous's review" }).click();
    await page.getByRole('textbox', { name: 'Seller reply to review' }).fill('Thanks!');
    await page.getByRole('button', { name: 'Post reply' }).click();
    await expect(page.locator('.sale-toast').first()).toContainText("Reply posted to reviewer's review.");
  });

  test('Post reply stays off for a reply of only invisible characters', async ({ page }) => {
    const posts = [];
    await useJar(page, { read: reviewReads('Bob'), write: replyWrite(posts) });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/reviews`);
    await page.getByRole('button', { name: "Reply to Bob's review" }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Seller reply to review' }).fill('​​⁠');
    const post = page.getByRole('button', { name: 'Post reply' });
    await expect(post).toHaveAttribute('aria-disabled', 'true');
    await post.dispatchEvent('click');
    await page.waitForTimeout(600);
    expect(posts).toEqual([]);
    await expect(page.getByRole('textbox', { name: 'Seller reply to review' })).toBeVisible();
  });

  test('a failed re-read after a posted reply keeps the reviews and shows the reply', async ({ page }) => {
    const posts = [];
    await useJar(page, { read: reviewReads('Bob', { failAfterWrite: () => posts.length > 0 }), write: replyWrite(posts) });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/reviews`);
    await page.getByRole('button', { name: "Reply to Bob's review" }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Seller reply to review' }).fill('Thanks, Bob!');
    await page.getByRole('button', { name: 'Post reply' }).click();
    await expect(page.locator('.sale-toast').first()).toContainText("Reply posted to @Bob's review.");
    await expect(page.getByRole('heading', { name: "Couldn't load your reviews" })).toHaveCount(0);
    await expect(page.locator('.stall-review-reply-body')).toHaveText('Thanks, Bob!');
    await expect(page.getByRole('button', { name: "Edit reply to Bob's review" })).toBeVisible();
  });
});
