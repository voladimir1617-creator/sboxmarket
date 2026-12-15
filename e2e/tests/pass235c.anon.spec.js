// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 235c: the item page's "Sold by" seller card.
// - A Steam name of only filler characters (U+3164, the usual "blank name")
//   drew "Sold by" over nothing, a "View ㅤ's stall" tooltip and a
//   "More from ㅤ" heading.
// - The card's initials took two UTF-16 units, so "B💀b" showed "B" and half
//   an emoji.
// - Back from the "Sold by" card or the "Visit stall" link left focus on
//   <body>, so a keyboard user started over from the top of the page.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
// `rename` changes seller 2's name in the item's listings; no avatars, so
// the card shows its initials.
async function useJar(page, rename) {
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
    if (u.pathname === '/api/sellers/avatars') return r.fulfill(json({}));
    if (rename != null && u.pathname === '/api/listings/item/22') {
      const res = await r.fetch();
      const rows = await res.json();
      for (const l of rows) if (l.sellerUserId === 2) l.sellerName = rename;
      return r.fulfill(json(rows));
    }
    return r.fallback();
  });
}

// Item 22 (Black Modern Watch): its cheapest listing is seller 2's (AtlasTrades).
test.describe('pass235c · item page seller card (real jar, writes stubbed)', () => {
  test('a blank Steam name reads as "Seller", not as nothing', async ({ page }) => {
    await useJar(page, 'ㅤ');
    await page.goto(`${JAR}/item/22`);
    const card = page.getByTestId('seller-trust');
    await expect(card.locator('.seller-trust-name')).toHaveText('Seller', { timeout: 20_000 });
    await expect(card.locator('a.seller-trust-head')).toHaveAttribute('title', "View Seller's stall");
    await expect(card.locator('.seller-trust-initials')).toHaveText('SE');
    await expect(page.getByRole('heading', { name: 'More from this seller' })).toBeVisible({ timeout: 15_000 });
  });

  test('initials keep a whole emoji', async ({ page }) => {
    await useJar(page, 'B\u{1F480}b');
    await page.goto(`${JAR}/item/22`);
    const card = page.getByTestId('seller-trust');
    await expect(card.locator('.seller-trust-name')).toHaveText('B\u{1F480}b', { timeout: 20_000 });
    await expect(card.locator('.seller-trust-initials')).toHaveText('B\u{1F480}');
  });

  test('Back from the "Sold by" card focuses it again', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/item/22`);
    const head = page.locator('section.seller-trust a.seller-trust-head');
    await expect(head).toBeVisible({ timeout: 20_000 });
    await head.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/stall\/2$/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { level: 1 })).toContainText('AtlasTrades', { timeout: 15_000 });
    await page.goBack();
    await expect(page.locator('section.seller-trust a.seller-trust-head')).toBeFocused({ timeout: 15_000 });
  });

  test('Back from "More from" Visit stall focuses that link again', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/item/22`);
    const visit = page.getByRole('link', { name: /^Visit stall/ });
    await expect(visit).toBeVisible({ timeout: 20_000 });
    await visit.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/stall\/2$/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { level: 1 })).toContainText('AtlasTrades', { timeout: 15_000 });
    await page.goBack();
    await expect(page.getByRole('link', { name: /^Visit stall/ })).toBeFocused({ timeout: 15_000 });
  });
});
