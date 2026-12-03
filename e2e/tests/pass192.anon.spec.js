// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 192.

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


// Pass 192: the market search box. A grid answer for text the user has
// since typed past no longer ends the loading state (or raises the
// "Couldn't refresh" line) while the newer search is still loading, and
// Clear search drops the row the arrow keys had highlighted.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed so no server data changes.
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
    if (req.method() !== 'GET') return r.fulfill(json({}));
    return r.fallback();
  });
}

const frame = (page) => page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => setTimeout(ok, 50))));

test.describe('pass192 · market search (real jar)', () => {
  test('an answer for text typed past keeps the newer search loading', async ({ page }) => {
    await useJar(page);
    let release;
    const held = new Promise((ok) => { release = ok; });
    const searchOf = (url) => new URL(url).searchParams.get('search');
    await page.route((u) => u.pathname === '/api/listings', async (r) => {
      const s = searchOf(r.request().url());
      if (s === 'wiz') { await held; return r.fulfill(json({ error: 'busy' }, 500)).catch(() => {}); }
      if (s === 'wizard') return; // still loading when the test ends
      return r.fallback();
    });
    await page.goto(`${JAR}/market`);
    const box = page.getByRole('combobox', { name: 'Search listings' });
    await expect(page.locator('.skeleton-card')).toHaveCount(0, { timeout: 20_000 });
    const wiz = page.waitForRequest((q) => q.url().includes('/api/listings') && searchOf(q.url()) === 'wiz');
    await box.fill('wiz');
    await wiz;
    const wizard = page.waitForRequest((q) => q.url().includes('/api/listings') && searchOf(q.url()) === 'wizard');
    await box.fill('wizard');
    await wizard;
    const answered = page.waitForResponse((s) => searchOf(s.url()) === 'wiz');
    release();
    await answered;
    await frame(page);
    await expect(page.locator('.skeleton-card')).toHaveCount(12);
    await expect(page.getByText(/Couldn.t (refresh|load) listings/)).toHaveCount(0);
  });

  test('Clear search forgets the highlighted suggestion', async ({ page }) => {
    await useJar(page);
    await page.addInitScript(() => {
      try { localStorage.setItem('sb_recent_searches', JSON.stringify(['boots', 'gloves', 'hat'])); } catch (_) {}
    });
    await page.goto(`${JAR}/market`);
    const box = page.getByRole('combobox', { name: 'Search listings' });
    await box.fill('wizard');
    const options = page.getByRole('listbox', { name: 'Search suggestions' }).getByRole('option');
    await expect(options.nth(1)).toBeVisible({ timeout: 20_000 });
    await box.press('ArrowDown');
    await box.press('ArrowDown');
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: 'Clear search' }).click();
    await expect(box).toBeFocused();
    await box.press('ArrowDown');
    const recent = page.getByRole('listbox', { name: 'Recent searches' });
    await expect(recent.getByRole('option')).toHaveCount(3);
    await expect(recent.locator('[aria-selected="true"]')).toHaveCount(0);
    await expect(box).not.toHaveAttribute('aria-activedescendant', /./);
  });
});
