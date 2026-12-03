// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 193.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const slow = (body, ms = 800) => (r) => new Promise((ok) => setTimeout(ok, ms)).then(() => r.fulfill(json(body)));

async function signedIn(page) {
  await page.addInitScript(() => { window.confirm = () => true; });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
async function asAdmin(page) {
  await signedIn(page);
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
}


// Pass 193: market category filter. While the grid loads a newly picked
// category, the results line no longer counts the previous category's rows
// under the new name, and a Load more still out for the previous filter no
// longer leaves the new filter's Load more stuck on "Loading…".

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed so no server data changes.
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
    if (req.method() !== 'GET') return r.fulfill(json({}));
    return r.fallback();
  });
}

const param = (url, k) => new URL(url).searchParams.get(k);
const isListings = (u) => u.pathname === '/api/listings';

test.describe('pass193 · market category filter (real jar)', () => {
  test('the results line waits for the picked category instead of counting the old rows', async ({ page }) => {
    await useJar(page);
    // The Hats answer is still out when the test ends.
    await page.route(isListings, (r) => (param(r.request().url(), 'category') === 'Hats' ? undefined : r.fallback()));
    await page.goto(`${JAR}/market`);
    const meta = page.locator('.results-meta');
    await expect(meta).toContainText(/items? found/, { timeout: 20_000 });
    await expect(page.getByRole('radiogroup', { name: 'Rarity filter' }).locator('.filter-count').first()).toBeVisible();
    const asked = page.waitForRequest((q) => q.url().includes('/api/listings') && param(q.url(), 'category') === 'Hats');
    await page.getByRole('navigation', { name: 'Category filter' }).getByRole('button', { name: 'Hats', exact: true }).click();
    await asked;
    await expect(meta).toHaveText(/Loading listings/);
    // The rarity counts were the old category's too.
    await expect(page.getByRole('radiogroup', { name: 'Rarity filter' }).locator('.filter-count')).toHaveCount(0);
  });

  test('Load more for the new category is not held by the old filter\'s page', async ({ page }) => {
    await useJar(page);
    const real = await (await page.request.get(`${JAR}/api/listings?limit=100`)).json();
    // A full first page, so Load more shows.
    const full = (cat) => Array.from({ length: 100 }, (_, i) => {
      const l = real[i % real.length];
      return { ...l, id: 900000 + i, item: { ...l.item, category: cat || l.item.category } };
    });
    await page.route(isListings, (r) => {
      const url = r.request().url();
      if (param(url, 'offset') && !param(url, 'category')) return; // the old filter's page 2 never answers
      return r.fulfill(json(full(param(url, 'category'))));
    });
    await page.goto(`${JAR}/market`);
    const more = page.getByRole('button', { name: /Load more \(100 listings loaded\)/ });
    await more.scrollIntoViewIfNeeded({ timeout: 20_000 });
    const page2 = page.waitForRequest((q) => q.url().includes('/api/listings') && !!param(q.url(), 'offset'));
    await more.click();
    await page2;
    await expect(page.getByRole('button', { name: 'Loading…' })).toBeVisible();
    await page.getByRole('navigation', { name: 'Category filter' }).getByRole('button', { name: 'Hats', exact: true }).click();
    await expect(page.locator('.skeleton-card')).toHaveCount(0);
    const next = page.getByRole('button', { name: /Load more \(100 listings loaded\)/ });
    await expect(next).toBeVisible();
    await expect(next).not.toHaveAttribute('aria-disabled', /./);
    const hats2 = page.waitForRequest((q) => q.url().includes('/api/listings') && param(q.url(), 'category') === 'Hats' && !!param(q.url(), 'offset'));
    await next.click();
    await hats2;
  });
});
