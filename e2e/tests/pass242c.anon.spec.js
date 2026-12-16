// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 242c: the market search box and its suggestions.
//  - Ctrl-click (or Ctrl+Enter, or a middle-click) on a suggestion replaced
//    the market with the item instead of opening it in a new tab.
//  - A typed space ("wizard hat") dropped the list and fetched the same rows
//    again, so the list blinked out between the words.
//  - Once Enter or Escape closed the list, a click or tap on the box did not
//    bring it back; a phone has no ArrowDown to do it.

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

async function suggestionsFor(page, text) {
  await page.goto(`${JAR}/market`);
  const box = page.getByRole('combobox', { name: 'Search listings' });
  await box.click({ timeout: 20_000 });
  await box.pressSequentially(text);
  const list = page.getByRole('listbox', { name: 'Search suggestions' });
  await expect(list.getByRole('option').first()).toBeVisible({ timeout: 10_000 });
  return { box, list };
}

test.describe('pass242c · market search suggestions (real jar, writes stubbed)', () => {
  test('Ctrl-click on a suggestion opens the item in a new tab and keeps the market and its list', async ({ page }) => {
    await useJar(page);
    const { box, list } = await suggestionsFor(page, 'wizard');
    const [popup] = await Promise.all([
      page.context().waitForEvent('page', { timeout: 5_000 }),
      list.getByRole('option').first().click({ modifiers: ['Control'] }),
    ]);
    await popup.waitForURL(/\/item\/\d+/);
    await popup.close();
    await expect(page).toHaveURL(/\/market/);
    await expect(list).toBeVisible();
    await expect(box).toBeFocused();
  });

  test('Ctrl+Enter on a highlighted suggestion opens the item in a new tab and keeps the market', async ({ page }) => {
    await useJar(page);
    const { box, list } = await suggestionsFor(page, 'wizard');
    await box.press('ArrowDown');
    await expect(box).toHaveAttribute('aria-activedescendant', 'search-opt-0');
    const [popup] = await Promise.all([
      page.context().waitForEvent('page', { timeout: 5_000 }),
      box.press('Control+Enter'),
    ]);
    await popup.waitForURL(/\/item\/\d+/);
    await popup.close();
    await expect(page).toHaveURL(/\/market/);
    await expect(list).toBeVisible();
  });

  test('typing a space between words keeps the suggestions on screen', async ({ page }) => {
    await useJar(page);
    const { box } = await suggestionsFor(page, 'wizard');
    await page.evaluate(() => {
      window.__listGone = 0;
      new MutationObserver(() => { if (!document.getElementById('search-suggest-listbox')) window.__listGone++; })
        .observe(document.body, { childList: true, subtree: true });
    });
    await box.press('Space');
    await page.waitForTimeout(700);
    await expect(page.getByRole('listbox', { name: 'Search suggestions' })).toBeVisible();
    expect(await page.evaluate(() => window.__listGone)).toBe(0);
  });

  test('phone: after Enter closes the suggestions, a tap on the box brings them back', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await useJar(page);
    const { box, list } = await suggestionsFor(page, 'hoodie');
    await box.press('Enter');
    await expect(list).toBeHidden();
    await expect(box).toBeFocused();
    await box.click();
    await expect(list).toBeVisible();
    await expect(box).toHaveAttribute('aria-expanded', 'true');
    await expect(box).not.toHaveAttribute('aria-activedescendant', /./);
  });

  test('desktop: after Escape closes the suggestions, a click on the box brings them back', async ({ page }) => {
    await useJar(page);
    const { box, list } = await suggestionsFor(page, 'wizard');
    await box.press('ArrowDown');
    await box.press('Escape');
    await expect(list).toBeHidden();
    await expect(box).toBeFocused();
    await box.click();
    await expect(list).toBeVisible();
    // Reopened with no row picked: Enter searches instead of opening an item.
    await expect(box).not.toHaveAttribute('aria-activedescendant', /./);
  });
});
