// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 174.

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


// Defect pass 174. Real-app tests take the server from JAR / E2E_BASE_URL,
// and every write the page could send is stubbed so no server data changes.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
const consent = (page) => page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
const devLogin = (page, id = 2) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const noWrites = (page) => page.route('**/api/**', (r) => (r.request().method() === 'GET' ? r.fallback() : r.fulfill(json({}))));

// After the settled frame: is the element's middle actually drawn on top there
// (not under the sticky site header)?
const drawnOnTop = (loc) => loc.evaluate((el) => new Promise((done) => {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + Math.min(40, r.width / 2), r.top + r.height / 2);
    done(!!hit && el.contains(hit));
  }));
}));

test.describe('Database pager (real app)', () => {
  for (const vp of [{ width: 1500, height: 900 }, { width: 1000, height: 900 }]) {
    test(`Next brings the results line into view below the sticky header at ${vp.width}px`, async ({ page }) => {
      await page.setViewportSize(vp);
      await consent(page);
      await noWrites(page);
      await page.goto(`${JAR}/db`);
      const meta = page.locator('.db-meta');
      await expect(meta).toContainText(/page 1 \/ [2-9]/, { timeout: 20_000 });
      const firstName = await page.locator('.db-table tbody tr').first().innerText();
      const next = page.getByRole('button', { name: 'Next →' });
      await next.scrollIntoViewIfNeeded();
      await next.click();
      await expect(meta).toContainText(/page 2 \//);
      // Page 2's rows are in (the skeleton is gone and the first row changed).
      await expect(page.getByRole('status', { name: 'Loading database' })).toHaveCount(0);
      await expect(page.locator('.db-table tbody tr').first()).not.toHaveText(firstName);
      expect(await drawnOnTop(meta)).toBe(true);
      expect(await drawnOnTop(page.locator('.db-table tbody tr').first())).toBe(true);
    });
  }

  test('a legend pick under the table brings the results line out from under the header', async ({ page }) => {
    await consent(page);
    await noWrites(page);
    await page.goto(`${JAR}/db`);
    const meta = page.locator('.db-meta');
    await expect(meta).toContainText(/results/, { timeout: 20_000 });
    const legend = page.getByRole('group', { name: 'Rarity tier legend' });
    await legend.scrollIntoViewIfNeeded();
    const standard = legend.getByRole('button', { name: 'Standard' });
    await standard.click();
    await expect(standard).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('status', { name: 'Loading database' })).toHaveCount(0);
    await expect(page.locator('.db-table tbody tr').first()).toBeVisible();
    expect(await drawnOnTop(meta)).toBe(true);
  });
});
