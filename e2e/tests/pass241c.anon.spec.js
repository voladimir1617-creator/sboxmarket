// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 241c: Back to an item page from a link on it left keyboard
// focus on <body> for the Similar offers cards, the "More from" cards and the
// breadcrumb, and on the item page's own "Item not found" panel.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
// An item page makes many /api/items reads at once; the jar's per-IP read
// budget can answer 429 on a busy run, so wait it out instead of losing a rail.
async function patient(p, req, r) {
  if (p.includes('/stream')) return null;
  for (let i = 0; i < 15; i++) {
    let res;
    // The page's last reads can still be out when the test ends.
    try { res = await r.fetch(); } catch (_) { return null; }
    if (res.status() !== 429) return { response: res };
    await later(1000);
  }
  return null;
}

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = patient, write = () => json({ ok: true }) } = {}) {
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
    try { return await (body ? r.fulfill(body) : r.fallback()); } catch (_) { return; }
  });
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Follow a link from the keyboard, then come Back to the item page.
async function followAndBack(page, link, landed) {
  const href = await link.getAttribute('href');
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(escapeRe(href) + '$'));
  await landed();
  await page.goBack();
  return href;
}

test.describe('pass241c · Back focus on the item page (real jar, writes stubbed)', () => {
  test('Back from a Similar offers card focuses that card', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/item/7`);
    const card = page.getByTestId('similar-offers').locator('a.similar-card').first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    const href = await followAndBack(page, card, () => expect(page.locator('h1.modal-name')).not.toHaveText('Lunar Jacket 2026', { timeout: 20_000 }));
    await expect(page.locator('h1.modal-name')).toHaveText('Lunar Jacket 2026', { timeout: 20_000 });
    await expect(page.getByTestId('similar-offers').locator(`a.similar-card[href="${href}"]`)).toBeFocused();
  });

  test('Back from a "More from" card focuses that card', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/item/7`);
    const card = page.locator('[data-more-from] + .similar-strip a.similar-card').first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    const href = await followAndBack(page, card, () => expect(page.locator('h1.modal-name')).not.toHaveText('Lunar Jacket 2026', { timeout: 20_000 }));
    await expect(page.locator('h1.modal-name')).toHaveText('Lunar Jacket 2026', { timeout: 20_000 });
    await expect(page.locator(`[data-more-from] + .similar-strip a[href="${href}"]`)).toBeFocused();
  });

  test('Back from a "More from" card focuses it while Similar offers is still loading', async ({ page }) => {
    let hold = false;
    await useJar(page, { read: async (p, req, r) => { if (hold && p.endsWith('/items/7/similar')) await later(15_000); return patient(p, req, r); } });
    await page.goto(`${JAR}/item/7`);
    const card = page.locator('[data-more-from] + .similar-strip a.similar-card').first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    hold = true;
    const href = await followAndBack(page, card, () => expect(page.locator('h1.modal-name')).not.toHaveText('Lunar Jacket 2026', { timeout: 20_000 }));
    await expect(page.locator(`[data-more-from] + .similar-strip a[href="${href}"]`)).toBeFocused();
    await expect(page.getByTestId('similar-offers')).toHaveCount(0);
  });

  test('Back from the breadcrumb category link focuses it', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/item/7`);
    const crumb = page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Jackets' });
    await expect(crumb).toBeVisible({ timeout: 20_000 });
    // Let the rails settle, as a reader would before leaving.
    await expect(page.getByTestId('similar-offers')).toBeVisible({ timeout: 20_000 });
    await followAndBack(page, crumb, () => expect(page.locator('h1.modal-name')).toHaveCount(0, { timeout: 20_000 }));
    await expect(page.locator('h1.modal-name')).toHaveText('Lunar Jacket 2026', { timeout: 20_000 });
    await expect(crumb).toBeFocused();
  });

  test('a quick Back from the market keeps its filters off the item address', async ({ page }) => {
    await useJar(page);
    test.setTimeout(90_000);
    const crumb = page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Jackets' });
    // Go Back a moment after the market has written its own address: the
    // window is a few milliseconds wide, so step across it.
    for (const wait of [0, 5, 10, 15, 20, 25, 30, 40, 50]) {
      await page.goto(`${JAR}/item/7`);
      await expect(crumb).toBeVisible({ timeout: 20_000 });
      await crumb.evaluate((a, ms) => new Promise((done) => {
        const write = window.history.replaceState;
        window.history.replaceState = function (state, title, url) {
          write.call(this, state, title, url);
          if (!String(url).endsWith('/market?category=Jackets')) return;
          window.history.replaceState = write;
          setTimeout(() => window.history.back(), ms);
        };
        window.addEventListener('popstate', function back() {
          if (window.location.pathname !== '/item/7') return;
          window.removeEventListener('popstate', back);
          setTimeout(done, 400);
        });
        a.click();
      }), wait);
      expect(await page.evaluate(() => window.location.pathname + window.location.search), `Back after ${wait} ms`).toBe('/item/7');
    }
  });

  test('Back from "Back to marketplace" on Item not found focuses that link', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/item/99999`);
    await expect(page.getByTestId('item-not-found')).toBeVisible({ timeout: 20_000 });
    const back = page.getByRole('link', { name: 'Back to marketplace' });
    await followAndBack(page, back, () => expect(page.getByTestId('item-not-found')).toHaveCount(0, { timeout: 20_000 }));
    await expect(page.getByTestId('item-not-found')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('link', { name: 'Back to marketplace' })).toBeFocused();
  });
});
