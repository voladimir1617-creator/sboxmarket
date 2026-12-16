// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 249 (B): Help Center and FAQ search highlighting. A question was
// listed for the search but the matched words in it were not marked: answers
// written with curly quotes were searched with quotes folded but marked as
// written, and a match running into a link in a Help answer was split across
// the link and the text around it and marked in neither.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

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

test.describe('pass249b · Help Center / FAQ search marks what matched', () => {
  test('Help: a search with a curly quote marks the answer it opened', async ({ page }) => {
    await useJar(page);
    // ‘sign in, as a phone keyboard types it; the answer reads "the ‘Sign in through Steam’ button".
    await page.goto(`${JAR}/help?q=%E2%80%98sign%20in`);
    const answer = page.locator('#help-faq-panel-1');
    await expect(answer).toContainText('Sign in through Steam', { timeout: 15_000 });
    await expect(answer.locator('mark')).toHaveText(['‘Sign in']);
  });

  test('Help: straight quotes mark an answer written with curly ones', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    const box = page.getByRole('searchbox', { name: 'Search frequently asked questions' });
    await box.fill("'sign in through steam'");
    await page.getByRole('button', { name: 'How do I sign in?' }).last().click();
    await expect(page.locator('#help-faq-panel-1 mark')).toHaveText(['‘Sign in through Steam’'], { timeout: 15_000 });
  });

  test('Help: a match running into a link in the answer is marked on both sides', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help?q=status.html%20probes`);
    const answer = page.locator('.help-faq-a');
    await expect(answer).toHaveCount(1, { timeout: 15_000 });
    // The link is still a link, its own part of the match marked inside it.
    await expect(answer.locator('a[href="/status.html"] mark')).toHaveText('status.html');
    await expect(answer.locator('mark')).toHaveText(['status.html', ' probes']);
  });

  test('FAQ page: a search with a curly quote marks the answer it lists', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/faq?q=%E2%80%98sign`);
    await expect(page.getByRole('heading', { level: 2, name: 'How do I sign in?' })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.info-modal mark')).toHaveText(['‘Sign']);
  });
});
