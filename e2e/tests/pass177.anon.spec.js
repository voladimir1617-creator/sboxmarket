// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 177.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const slow = (body, ms = 800) => (r) => new Promise((ok) => setTimeout(ok, ms)).then(() => r.fulfill(json(body)));

async function signedIn(page) {
  await page.addInitScript(() => { window.confirm = () => true; });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
async function asAdmin(page) {
  await signedIn(page);
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
}

// Pass 177: hover-only home rail arrows, sort picker at 200% zoom, stall bio paste.

const base = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Real-jar tests: every write is answered here, never by the server.
async function noWrites(page, seen = []) {
  await page.route('**/api/**', (r) => {
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(r.request().method())) { seen.push(r.request().url()); return r.fulfill(json({})); }
    return r.fallback();
  });
  return seen;
}

test.describe('pass 177 sort picker at 200% zoom', () => {
  test.use({ viewport: { width: 640, height: 450 } });
  test('the market Sort listings panel stays above the screen bottom and the tab bar', async ({ page }) => {
    await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
    await noWrites(page);
    await page.goto(`${base}/market`);
    const chip = page.getByRole('button', { name: 'Sort listings' });
    await expect(chip).toBeVisible({ timeout: 20_000 });
    await chip.click();
    const panel = page.getByRole('listbox');
    await expect(panel).toBeVisible();
    const limit = await page.evaluate(() => {
      const bar = document.querySelector('.csfloat-mobile-nav');
      const r = bar && bar.getBoundingClientRect();
      return r && r.height > 0 ? Math.min(window.innerHeight, r.top) : window.innerHeight;
    });
    const box = await panel.boundingBox();
    expect(box.y + box.height).toBeLessThanOrEqual(limit);
    // Every option is still reachable inside the panel.
    const last = panel.getByRole('option').last();
    await last.scrollIntoViewIfNeeded();
    const lb = await last.boundingBox();
    expect(lb.y + lb.height).toBeLessThanOrEqual(limit + 1);
  });
});

test.describe('pass 177 stall bio paste', () => {
  test('a bio with only added spaces and blank lines is unchanged and does not re-save', async ({ page }) => {
    const seen = await noWrites(page);
    await page.request.get(`${base}/api/auth/steam/dev-login?userId=2&next=/`);
    await page.route('**/api/listings/stall/2', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = await res.json();
      body.seller.stallBio = 'Fast trades, usually same day.';
      return r.fulfill(json(body));
    });
    await page.goto(`${base}/stall/2`);
    await page.getByRole('button', { name: /Edit/ }).filter({ hasText: /✎ Edit/ }).first().click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Stall bio' });
    await expect(box).toHaveValue('Fast trades, usually same day.');
    await box.fill('  Fast trades, usually same day.\n\n');
    const save = page.getByRole('button', { name: /^Save$/ });
    await expect(save).toHaveAttribute('aria-disabled', 'true');
    await save.click({ force: true });
    await box.press('Control+Enter');
    await expect(box).toBeVisible();
    expect(seen.filter((u) => /stall-bio/.test(u))).toHaveLength(0);
  });
});
