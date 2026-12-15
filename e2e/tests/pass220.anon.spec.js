// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 220: the market filter sidebar's rarity options. Picking one
// blanked the other rarities' counts, and Alt+Left (the browser's Back) on
// an option changed the filter instead.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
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
    const body = await read(u.pathname, req, r, u);
    return body ? r.fulfill(body) : r.fallback();
  });
}

const rarityGroup = (page) => page.getByRole('radiogroup', { name: 'Rarity filter' });
const option = (page, name) => rarityGroup(page).getByRole('radio', { name: new RegExp('^' + name + '\\b') });

test.describe('pass220 · market rarity filter (real jar)', () => {
  test('picking a rarity keeps the other rarities\' counts', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market`);
    const scarce = option(page, 'Scarce').locator('.filter-count');
    const standard = option(page, 'Standard').locator('.filter-count');
    await expect(scarce).toHaveText(/^\d+$/, { timeout: 20_000 });
    const before = { scarce: await scarce.textContent(), standard: await standard.textContent() };
    await option(page, 'Limited').click();
    await expect(page.locator('.results-meta')).toContainText(/items? found.*Limited/, { timeout: 8000 });
    await expect(option(page, 'Limited')).toHaveAttribute('aria-checked', 'true');
    // "Scarce" and "Standard" still say how many there are, not nothing.
    await expect(scarce).toHaveText(before.scarce || '');
    await expect(standard).toHaveText(before.standard || '');
  });

  test('Alt+Left on a rarity option is the browser\'s Back, not a filter change', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market?rarity=Limited`);
    const limited = option(page, 'Limited');
    await expect(limited).toHaveAttribute('aria-checked', 'true', { timeout: 20_000 });
    await expect(page.locator('.results-meta')).toContainText(/items? found/, { timeout: 8000 });
    await limited.focus();
    await page.keyboard.press('Alt+ArrowLeft');
    await page.keyboard.press('Control+End');
    await page.waitForTimeout(600);
    // The page did not quietly drop the filter (to All, or jump to the last option).
    await expect(page).not.toHaveURL(new RegExp('/market(\\?(?!.*rarity=Limited).*)?$'));
    if (/\/market/.test(page.url())) await expect(limited).toHaveAttribute('aria-checked', 'true');
  });
});
