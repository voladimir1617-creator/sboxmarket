// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 228b: the Help Center's ways to reach support.
// Back from a support link at the foot of the Help Center or the FAQ came
// back at the top of the page with focus on <body>, a whole page away from
// the link the user had followed. The Help Center's "Still need a hand?"
// line also ran its priority note on as a comma splice.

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

test.describe('pass228b · Back from a support link keeps the user at it (real jar, writes stubbed)', () => {
  test('Help Center: Back from Contact Support puts focus back on Contact Support', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    const link = page.getByRole('link', { name: 'Contact Support' });
    await link.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await link.click();
    await expect(page).toHaveURL(/\/support$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/help$/);
    const back = page.getByRole('link', { name: 'Contact Support' });
    await expect(back).toBeFocused({ timeout: 10_000 });
    await expect(back).toBeInViewport();
  });

  test('Help Center: Back from the no-match Open a ticket puts focus back on it', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help?q=zzqqxx`);
    const link = page.getByRole('link', { name: 'Open a ticket', exact: true });
    await link.click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/support$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/help\?q=zzqqxx$/);
    const back = page.getByRole('link', { name: 'Open a ticket', exact: true });
    await expect(back).toBeFocused({ timeout: 10_000 });
    await expect(back).toBeInViewport();
  });

  test('FAQ: Back from Still stuck? Open a ticket puts focus back on it', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/faq`);
    const link = page.getByTestId('faq-still-stuck').getByRole('link', { name: 'Open a ticket', exact: true });
    await link.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await link.click();
    await expect(page).toHaveURL(/\/support$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/faq$/);
    const back = page.getByTestId('faq-still-stuck').getByRole('link', { name: 'Open a ticket', exact: true });
    await expect(back).toBeFocused({ timeout: 10_000 });
    await expect(back).toBeInViewport();
  });
});

test.describe('pass228b · Help Center contact copy (real jar)', () => {
  test('"Still need a hand?" sets the priority note apart instead of a comma splice', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    const box = page.locator('.help-contact');
    await expect(box.getByRole('heading', { name: 'Still need a hand?', level: 2 })).toBeVisible({ timeout: 20_000 });
    await expect(box).toContainText('staff will answer as soon as they can (trade, payment and refund issues first).');
    await expect(box).not.toContainText('as soon as they can, trade');
  });
});
