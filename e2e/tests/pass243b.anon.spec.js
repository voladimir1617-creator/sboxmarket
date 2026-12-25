// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 243b: Help Center and FAQ search.
//  - A phone keyboard types a curly apostrophe ("can’t"); the answers are
//    written with a straight one, so the search read "No FAQs match".
//  - The Help Center lists its questions under group headings ("When
//    something goes wrong", "Buying and selling"); searching for a heading's
//    name, or a /help?q= link to one, read "No FAQs match".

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

const helpSearch = (page) => page.getByRole('searchbox', { name: 'Search frequently asked questions' });
const groups = (page) => page.getByTestId('help-faq-group');

test.describe('pass243b · Help Center and FAQ search (real jar, writes stubbed)', () => {
  test('Help Center: a curly apostrophe finds the answers written with a straight one', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    const box = helpSearch(page);
    await box.fill("can't");
    const straight = await page.locator('.help-faq-row').count();
    expect(straight).toBeGreaterThan(0);
    await box.fill('can’t');
    await expect(page.getByText(/No FAQs match/)).toHaveCount(0);
    await expect(page.locator('.help-faq-row')).toHaveCount(straight);
  });

  test('Help Center: searching a group heading lists that group', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    const all = page.locator('.help-faq-row');
    await expect(all.first()).toBeVisible();
    const box = helpSearch(page);
    await box.fill('When something goes wrong');
    await expect(page.getByText(/No FAQs match/)).toHaveCount(0);
    await expect(groups(page)).toHaveText(['When something goes wrong']);
    await expect(page.getByRole('button', { name: 'How do I avoid scams?' })).toBeVisible();
    await box.fill('buying and selling');
    await expect(groups(page)).toContainText(['Buying and selling']);
    await expect(page.getByRole('button', { name: 'How do I run an auction (as a seller)?' })).toBeVisible();
  });

  test('Help Center: a /help?q= link to a group opens its first answer', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help?q=${encodeURIComponent('When something goes wrong')}`);
    await expect(page.getByRole('heading', { name: 'Help Center', level: 1 })).toBeVisible();
    await expect(page.getByText(/No FAQs match/)).toHaveCount(0);
    const q = page.getByRole('button', { name: 'My purchase is stuck, what do I do?' });
    await expect(q).toHaveAttribute('aria-expanded', 'true');
    await expect(q).toBeFocused();
  });

  test('FAQ: a curly apostrophe finds the answers written with a straight one', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/faq`);
    const box = page.getByRole('textbox', { name: 'Search FAQ' });
    await box.fill('you’ll');
    await expect(page.getByText(/No FAQs match/)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'How does depositing work?' })).toBeVisible();
  });
});
