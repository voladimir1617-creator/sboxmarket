// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 233 (C): Help Center deep links and Back.
//  - Back from Contact Support after a search opened an answer the user had
//    never opened and scrolled to it, leaving the focused link off screen.
//  - An answer left open when the Help link was followed on /help?q= was
//    closed again on Back from a link in that answer.
//  - A ?q= of only spaces or invisible characters scrolled the page down to
//    the first answer and put focus there.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page) {
  await page.addInitScript(() => {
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
const heading = (page) => page.getByRole('heading', { name: 'Help Center', level: 1 });

test.describe('pass233c · Help Center deep links and Back (real jar, writes stubbed)', () => {
  test('Back from Contact Support after a search keeps answers closed and the link in view', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    await page.getByRole('searchbox', { name: 'Search frequently asked questions' }).fill('withdraw');
    await expect(page).toHaveURL(/\/help\?q=withdraw$/);
    await expect(page.locator('.help-faq-q[aria-expanded="true"]')).toHaveCount(0);
    const contact = page.getByRole('link', { name: /Contact Support/ });
    await contact.click();
    await expect(page).toHaveURL(/\/support$/);
    await page.goBack();
    await expect(heading(page)).toBeVisible();
    await expect(contact).toBeFocused();
    await page.waitForTimeout(400);
    // Nothing the user had not opened is opened, and the focused link stays on screen.
    await expect(page.locator('.help-faq-q[aria-expanded="true"]')).toHaveCount(0);
    await expect(contact).toBeInViewport();
  });

  test('Back from a link in an answer kept open by the Help link reopens that answer', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help?q=status`);
    const question = page.getByRole('button', { name: /Is there a system status page\?/ });
    await expect(question).toHaveAttribute('aria-expanded', 'true');
    // The nav Help link clears the search; the answer stays open.
    await page.locator('nav.nav-links a', { hasText: 'Help' }).click();
    await expect(page).toHaveURL(/\/help$/);
    await expect(question).toHaveAttribute('aria-expanded', 'true');
    await page.locator('.help-faq-a a[href="/status.html"]').click();
    await expect(page).toHaveURL(/\/status\.html$/);
    await page.goBack();
    await expect(heading(page)).toBeVisible();
    await expect(question).toHaveAttribute('aria-expanded', 'true');
    await expect(question).toBeFocused();
    await expect(page.locator('#help-faq-q-0')).toHaveAttribute('aria-expanded', 'false');
  });

  for (const [label, raw] of [['spaces', '%20%20'], ['a zero-width space', '%E2%80%8B']]) {
    test(`/help?q= of only ${label} opens at the top, like /help`, async ({ page }) => {
      await useJar(page);
      await page.goto(`${JAR}/help?q=${raw}`);
      await expect(heading(page)).toBeVisible();
      await expect(page.locator('#help-faq-q-0')).toBeVisible();
      await page.waitForTimeout(500);
      await expect(page.locator('#help-faq-q-0')).not.toBeFocused();
      await expect(heading(page)).toBeInViewport();
    });
  }
});
