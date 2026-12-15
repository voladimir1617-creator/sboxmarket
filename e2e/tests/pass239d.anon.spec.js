// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 239d: the FAQ page's search and its ways to reach support.
// Back from the no-match "Open a ticket" or the banner's "Open a support
// ticket" came back with focus on <body>, though the Help Center (and the
// FAQ's own "Still stuck?" link) put it back on the link the user followed.
// Escape in the FAQ search box left the search in place, where the Help
// Center's box clears it.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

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

test.describe('pass239d · FAQ search and support links (real jar, writes stubbed)', () => {
  test('FAQ: Back from the no-match Open a ticket puts focus back on it', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/faq?q=zzqqxx`);
    const link = page.getByRole('link', { name: 'Open a ticket', exact: true });
    await link.click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/support$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/faq\?q=zzqqxx$/);
    const back = page.getByRole('link', { name: 'Open a ticket', exact: true });
    await expect(back).toBeFocused({ timeout: 10_000 });
    await expect(back).toBeInViewport();
  });

  test('FAQ: Back from the banner Open a support ticket puts focus back on it', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/faq`);
    const link = page.locator('.faq-support-banner').getByRole('link', { name: 'Open a support ticket' });
    await link.click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/support$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/faq$/);
    await expect(page.locator('.faq-support-banner').getByRole('link', { name: 'Open a support ticket' })).toBeFocused({ timeout: 10_000 });
  });

  test('FAQ: Escape in the search box clears the search and its ?q=, as in the Help Center', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/faq`);
    const box = page.getByRole('textbox', { name: 'Search FAQ' });
    await box.fill('zzqqxx', { timeout: 20_000 });
    await expect(page.getByRole('heading', { name: /No FAQs match/ })).toBeVisible();
    await expect(page).toHaveURL(/\/faq\?q=zzqqxx$/);
    await box.press('Escape');
    await expect(box).toHaveValue('');
    await expect(box).toBeFocused();
    await expect(page).toHaveURL(/\/faq$/);
    await expect(page.getByRole('heading', { name: /No FAQs match/ })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'How do I sign in?', level: 2 })).toBeVisible();
  });
});
