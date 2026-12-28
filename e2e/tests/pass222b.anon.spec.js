// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 222b: Back to an item page opened on a seller's listing
// (?listing=) from an item in its "Similar offers" rail jumped to that
// listing row again instead of the rail the shopper had left from.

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
const scrollTop = (page) => page.evaluate(() => Math.round(Math.max(window.scrollY || 0, document.querySelector('.layout')?.scrollTop || 0)));

test.describe('pass222b · market cards and item pages (real jar, writes stubbed)', () => {
  test('Back to an item opened on a listing returns to the Similar offers rail, not the listing row', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/item/7?listing=14`);
    const card = page.getByTestId('similar-offers').locator('a.similar-card').first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    // Let the late rails settle, then go down to the Similar offers rail.
    await page.waitForTimeout(1500);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const left = await scrollTop(page);
    expect(left).toBeGreaterThan(1500);
    const href = await card.getAttribute('href');
    await card.click();
    await expect(page).toHaveURL(new RegExp(href.replace('?', '\\?') + '$'));
    await expect(page.locator('h1.modal-name')).toBeVisible({ timeout: 20_000 });
    await page.goBack();
    await expect(page.getByTestId('similar-offers')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('h1.modal-name')).toHaveText('Lunar Jacket 2026');
    await page.waitForTimeout(1200);
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(left - 40);
    // Late rails can grow the page a little; the rail being on screen is what counts.
    // The rail the shopper left from is on screen again.
    await expect(card).toBeInViewport();
  });

  test('Back still reaches the Similar offers rail when the other rails get no answer', async ({ page }) => {
    await useJar(page);
    // The way back is answered from the first visit's replies, so the server's
    // own read limit cannot make the page any shorter than this test does.
    const seen = new Map();
    const keep = async (r) => {
      if (!r.ok() || !r.url().startsWith(`${JAR}/api/`) || r.url().includes('/stream/')) return;
      try { seen.set(r.url(), { contentType: r.headers()['content-type'], body: await r.text() }); } catch (_) {}
    };
    page.on('response', keep);
    await page.goto(`${JAR}/item/7?listing=14`);
    const card = page.getByTestId('similar-offers').locator('a.similar-card').first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(1500);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    page.off('response', keep);
    const stood = (await card.boundingBox()).y;
    const href = await card.getAttribute('href');
    await card.click();
    await expect(page).toHaveURL(new RegExp(href.replace('?', '\\?') + '$'));
    await expect(page.locator('h1.modal-name')).toBeVisible({ timeout: 20_000 });
    // A busy server refuses the side reads, so the page stays shorter than it
    // was when the shopper left it.
    let refused = 0;
    await page.route(`${JAR}/api/**`, (r) => {
      const was = seen.get(r.request().url());
      return was ? r.fulfill({ status: 200, ...was }) : r.fallback();
    });
    await page.route(/\/api\/(sellers|buy-orders|reviews|offers|bids|items\/batch)\b/, async (r) => {
      refused += 1;
      await r.fulfill({ status: 429, contentType: 'application/json', body: '{}' });
    });
    await page.goBack();
    await expect(page.locator('h1.modal-name')).toHaveText('Lunar Jacket 2026', { timeout: 20_000 });
    await expect(card).toBeVisible({ timeout: 20_000 });
    // The refused buy orders leave their 215px out above the rail: the rail has
    // to stand where it stood on the screen, whatever the page's length is now.
    await expect.poll(async () => Math.abs((await card.boundingBox()).y - stood)).toBeLessThan(40);
    await expect(card).toBeInViewport();
    expect(refused).toBeGreaterThan(0);
  });
});
