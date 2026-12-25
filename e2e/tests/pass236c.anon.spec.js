// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 236 (C): Back from a link on the home page's hero or FAQ
// accordion reopened the page with every question shut and focus on <body>,
// so a keyboard user started over from the top of the page.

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

const faq = (page) => page.locator('section[aria-label="Frequently asked questions"]');
const openStates = (page) => faq(page).locator('details').evaluateAll((ds) => ds.map((d) => d.open));

test.describe('pass236c · home FAQ accordion and hero links on Back (real jar, writes stubbed)', () => {
  test('FAQ: the questions left open are still open after Back from View full FAQ', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/`);
    const qs = faq(page).locator('summary');
    await qs.nth(1).click({ timeout: 20_000 });
    await qs.nth(3).click();
    await expect.poll(() => openStates(page)).toEqual([false, true, false, true, false]);
    await page.getByRole('link', { name: /View full FAQ/ }).click();
    await expect(page).toHaveURL(/\/faq$/);
    await page.goBack();
    await expect(qs.first()).toBeVisible();
    await expect.poll(() => openStates(page)).toEqual([false, true, false, true, false]);
  });

  test('FAQ: Back from View full FAQ puts focus back on that link', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/`);
    const more = page.getByRole('link', { name: /View full FAQ/ });
    await more.focus({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/faq$/);
    await page.goBack();
    await expect(more).toBeFocused();
    await expect(more).toBeInViewport();
  });

  test('Hero: Back from the Sell skins link puts focus back on it', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/`);
    const hero = page.locator('.csfloat-home-hero-actions');
    await hero.getByRole('link', { name: /Sell skins/ }).click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/sell$/);
    await page.goBack();
    await expect(hero.getByRole('link', { name: /Sell skins/ })).toBeFocused();
  });

  test('Hero: Back from the Marketplace link puts focus back on it, and a fresh visit does not', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/`);
    const hero = page.locator('.csfloat-home-hero-actions');
    await hero.getByRole('link', { name: /Marketplace/ }).click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/market$/);
    await page.goBack();
    await expect(hero.getByRole('link', { name: /Marketplace/ })).toBeFocused();
    // Coming home by a new link is not a return: nothing is focused for it.
    await page.evaluate(() => { history.pushState({}, '', '/market'); dispatchEvent(new PopStateEvent('popstate')); });
    await page.evaluate(() => { history.pushState({}, '', '/'); dispatchEvent(new PopStateEvent('popstate')); });
    await expect(hero.getByRole('link', { name: /Marketplace/ })).toBeVisible();
    await page.waitForTimeout(150);
    await expect(hero.getByRole('link', { name: /Marketplace/ })).not.toBeFocused();
  });
});
