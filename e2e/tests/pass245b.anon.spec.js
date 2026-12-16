// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 245 (B): the stall page's seller reply editor on reviews, as
// the seller on their own stall. A reply of only invisible characters could
// be posted (the server saves it as no reply, so the old reply was gone), a
// failed Remove reply did not say what failed and dropped the 5xx ref, a
// reply box opened while Remove reply was out closed and lost its text when
// the removal landed, and a posted reply showed the typed text instead of
// what the server saved when the re-read after it failed.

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
    const body = await read(u.pathname, req, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

// Seller 2 (AtlasTrades) with one fresh review by Bob, optionally already replied to.
function reviewReads(sellerReply, { failAfterWrite = () => false } = {}) {
  const review = { id: 9245, toUserId: 2, rating: 5, comment: 'Smooth trade', itemName: 'Test crate',
    fromDisplayName: 'Bob', createdAt: Date.now() - 3600_000, sellerReply };
  return (p) => {
    if (p === '/api/reviews/user/2') return failAfterWrite() ? json({ error: 'boom' }, 500) : json([review]);
    if (p === '/api/reviews/user/2/summary') return json({ count: 1, average: 5, histogram: [1, 0, 0, 0, 0] });
    return null;
  };
}
const box = (page) => page.getByRole('textbox', { name: 'Public reply to this review' });

test.describe('pass245b · stall seller reply editor (real jar, writes stubbed)', () => {
  test('Post reply stays off for a reply of only invisible characters', async ({ page }) => {
    const posts = [];
    await useJar(page, {
      read: reviewReads('Thanks for the trade'),
      write: (p, req) => { if (p.endsWith('/reply')) posts.push(req.postDataJSON()); return json({ id: 9245, sellerReply: null }); },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: "Edit reply to Bob's review" }).click({ timeout: 20_000 });
    await box(page).fill('ㅤ​');
    const post = page.getByRole('button', { name: 'Post reply' });
    await expect(post).toBeDisabled();
    await post.dispatchEvent('click');
    await page.waitForTimeout(600);
    expect(posts).toEqual([]);
    await expect(box(page)).toBeVisible();
  });

  test('a failed Remove reply says what failed and keeps the error ref', async ({ page }) => {
    await useJar(page, {
      read: reviewReads('Thanks for the trade'),
      write: (p) => (p.endsWith('/reply')
        ? json({ error: 'Internal error', message: 'Internal error', code: 'INTERNAL', correlationId: 'abcd1234ef' }, 500)
        : json({ ok: true })),
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: "Remove reply to Bob's review" }).click({ timeout: 20_000 });
    await expect(page.locator('.stall-review [role="alert"]'))
      .toHaveText("Could not remove your reply to Bob's review. Internal error · ref abcd1234");
  });

  test('a reply box opened while Remove reply is out keeps its text', async ({ page }) => {
    await useJar(page, {
      read: reviewReads('Thanks for the trade'),
      write: async (p) => {
        if (p.endsWith('/reply')) { await later(1500); return json({ id: 9245, sellerReply: null }); }
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: "Remove reply to Bob's review" }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: "Edit reply to Bob's review" }).click();
    await box(page).fill('Sorry about the delay, Bob');
    await page.waitForTimeout(2500);
    await expect(box(page)).toHaveValue('Sorry about the delay, Bob');
    await expect(box(page)).toBeFocused();
  });

  test('a posted reply shows what the server saved when the re-read fails', async ({ page }) => {
    const posts = [];
    await useJar(page, {
      read: reviewReads(null, { failAfterWrite: () => posts.length > 0 }),
      write: (p, req) => {
        if (p.endsWith('/reply')) { posts.push(req.postDataJSON()); return json({ id: 9245, sellerReply: 'Thanks Bob', sellerReplyAt: Date.now() }); }
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: "Reply to Bob's review" }).click({ timeout: 20_000 });
    await box(page).fill('Thanks   <b>Bob</b>');
    await page.getByRole('button', { name: 'Post reply' }).click();
    await expect.poll(() => posts.length).toBe(1);
    await expect(page.locator('.stall-review-reply-body')).toHaveText('Thanks Bob');
    await expect(page.getByRole('button', { name: "Edit reply to Bob's review" })).toBeFocused();
  });
});
