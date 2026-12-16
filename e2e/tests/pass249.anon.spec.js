// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 249: Back to an item page.
// - Back from the "No active listings" Database link left keyboard focus on
//   <body>, so a keyboard user started over from the top of the page.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
// An item page makes many /api/items reads at once; the jar's per-IP read
// budget can answer 429 on a busy run, so wait it out instead of losing a rail.
async function patient(p, req, r) {
  if (p.includes('/stream')) return null;
  for (let i = 0; i < 15; i++) {
    const res = await r.fetch();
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
    return body ? r.fulfill(body) : r.fallback();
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

test.describe('pass249 · Back to the item page (real jar, writes stubbed)', () => {
  test('Back from the "No active listings" Database link focuses that link', async ({ page }) => {
    // Nobody is selling it: the page shows its "No active listings" panel.
    await useJar(page, { read: (p, req, r) => (p === '/api/listings/item/7' ? json([]) : patient(p, req, r)) });
    await page.goto(`${JAR}/item/7`);
    await expect(page.locator('h1.modal-name')).toHaveText('Lunar Jacket 2026', { timeout: 20_000 });
    const db = page.locator('#main a[href^="/db?q="]');
    await expect(db).toBeVisible({ timeout: 20_000 });
    // Let the rails settle, as a reader would before leaving.
    await expect(page.getByTestId('similar-offers')).toBeVisible({ timeout: 20_000 });
    await db.focus();
    await page.keyboard.press('Enter');
    // The Database page tidies the query into its own form (q=Lunar+Jacket+2026).
    await expect(page).toHaveURL(/\/db\?q=Lunar(\+|%20)Jacket/);
    await expect(page.locator('h1.modal-name')).toHaveCount(0, { timeout: 20_000 });
    await page.goBack();
    await expect(page.locator('h1.modal-name')).toHaveText('Lunar Jacket 2026', { timeout: 20_000 });
    await expect(page.locator('#main a[href^="/db?q="]')).toBeFocused();
  });
});
