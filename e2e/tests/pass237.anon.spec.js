// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 237: the home page's marketplace rail (Top Deals / Newest Items /
// Scarce Items / Visit Marketplace) and the preview strip's "View all N
// listings" link. Back from any of them put focus on <body>; the rail's
// heading called plain links "tabs".

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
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
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    return r.fallback();
  });
}

// Top Deals shows only when the market has one; the sample data may have none.
const haveDeals = (page) => page.route(/\/api\/listings\?discount=10&limit=1$/, (r) => r.fulfill(json({ items: [{ id: 1 }], total: 1 })));

const rail = (page) => page.locator('.csfloat-home-rail');
const tail = (page) => page.locator('a.csfloat-home-preview-tail');
// The market has settled (its URL sync has run) once the result count shows.
const marketShown = (page) => expect(page.getByText(/(\d+|No) items? found/)).toBeVisible({ timeout: 15_000 });
const goHome = (page) => page.evaluate(() => { history.pushState({}, '', '/'); dispatchEvent(new PopStateEvent('popstate')); });

test.describe('pass237 · home marketplace rail and View all (real jar, writes stubbed)', () => {
  test('Rail: Back from Top Deals and from Visit Marketplace puts focus back on that link', async ({ page }) => {
    await useJar(page);
    await haveDeals(page);
    await page.goto(`${JAR}/`);
    const deals = rail(page).getByRole('link', { name: 'Top Deals' });
    await deals.click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/market\?sort=discount/);
    await marketShown(page);
    await page.goBack();
    await expect(deals).toBeFocused();
    const visit = rail(page).getByRole('link', { name: /Visit Marketplace/ });
    await visit.focus();
    await page.keyboard.press('Enter');
    await marketShown(page);
    await page.goBack();
    await expect(visit).toBeFocused();
  });

  test('Rail: Back from Scarce Items puts focus back on it', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/`);
    const rare = rail(page).getByRole('link', { name: 'Scarce Items' });
    await rare.click({ timeout: 20_000 });
    await expect(page).toHaveURL(/rarity=Off-Market/);
    await marketShown(page);
    await page.goBack();
    await expect(rare).toBeFocused();
  });

  test('View all: Back puts focus back on the link', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/`);
    await expect(tail(page)).toContainText(/View all/, { timeout: 20_000 });
    await tail(page).click();
    await marketShown(page);
    await page.goBack();
    await expect(tail(page)).toBeFocused();
  });

  test('Rail heading names what the links do, not "tabs"', async ({ page }) => {
    await useJar(page);
    await haveDeals(page);
    await page.goto(`${JAR}/`);
    await expect(rail(page).getByRole('link', { name: 'Top Deals' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('heading', { name: /tabs/i })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Browse the marketplace' }).getByRole('heading', { name: 'On the market now' })).toBeVisible();
  });
});
